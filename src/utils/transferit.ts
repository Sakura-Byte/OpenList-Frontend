import type { ClientOffload, PResp } from "~/types"
import { getPlatform } from "./compatibility"
import { r } from "./request"

const MEGA_CS_ENDPOINT = "https://g.api.mega.co.nz/cs"
const GFS_CACHE_TTL_MS = 45_000
const GFS_CACHE_MAX_ENTRIES = 500
// Phones can need well over 10s for MEGA proof-of-work; the proxy fallback covers real failures.
const HASHCASH_TIMEOUT_MS = 45_000

const MEGA_ERROR_MESSAGES: Record<number, string> = {
  [-8]: "Transfer.it link expired (-8)",
  [-9]: "Transfer.it file not found or deleted (-9)",
  [-11]: "Transfer.it access denied (-11)",
  [-14]: "Transfer.it invalid password (-14)",
  [-16]: "Transfer.it content unavailable (-16)",
  [-19]: "Transfer.it download limit reached (-19)",
}

interface CacheEntry {
  baseUrl: string
  expiresAt: number
}

const gfsUrlCache = new Map<string, CacheEntry>()
const inFlightMints = new Map<string, Promise<string>>()
let csSeq = 1

function cacheKey(offload: ClientOffload): string {
  return `${offload.xh}:${offload.node}:${offload.pw_hash ?? ""}`
}

function evictCache(key: string) {
  gfsUrlCache.delete(key)
}

function setCachedBaseUrl(key: string, baseUrl: string) {
  const now = Date.now()
  if (gfsUrlCache.size >= GFS_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of gfsUrlCache) {
      if (now >= entry.expiresAt) {
        gfsUrlCache.delete(k)
      }
    }
    if (gfsUrlCache.size >= GFS_CACHE_MAX_ENTRIES) {
      const oldestKey = gfsUrlCache.keys().next().value
      if (oldestKey !== undefined) {
        gfsUrlCache.delete(oldestKey)
      }
    }
  }
  gfsUrlCache.set(key, {
    baseUrl,
    expiresAt: now + GFS_CACHE_TTL_MS,
  })
}

export function evictTransferItCache(offload: ClientOffload) {
  evictCache(cacheKey(offload))
}

export function isTransferItOffload(
  offload?: ClientOffload | null,
): offload is ClientOffload {
  return Boolean(
    offload && offload.provider === "transferit" && offload.xh && offload.node,
  )
}

// iOS/iPadOS WebKit suspends JS in background/PiP sessions, so media streams
// should use the proxy/CF Worker raw_url instead of short-lived gfs URLs.
export function shouldBypassTransferItMediaOffload(): boolean {
  return getPlatform() === "iOS"
}

export function warmMintTransferItDirectUrl(offload?: ClientOffload): void {
  if (!isTransferItOffload(offload)) return
  void mintTransferItDirectUrl(offload, false).catch(() => {})
}

const HASHCASH_WORKER_SOURCE = `
function b64uDecode(str) {
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64uEncode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}

self.onmessage = async function (e) {
  try {
    const header = e.data;
    const parts = String(header || "").split(":");
    if (parts.length < 4 || parts[0] !== "1") {
      throw new Error("Unsupported X-Hashcash challenge format");
    }
    if (!self.crypto || !self.crypto.subtle) {
      throw new Error("WebCrypto subtle API unavailable in worker");
    }
    const easiness = Number.parseInt(parts[1], 10);
    if (!Number.isFinite(easiness)) {
      throw new Error("Invalid X-Hashcash easiness");
    }
    const tokenStr = parts[3];
    const tokenBytes = b64uDecode(tokenStr);

    const numReplications = 262144;
    const slotSize = 48;
    const buf = new Uint8Array(4 + numReplications * slotSize);
    const slot = new Uint8Array(slotSize);
    slot.set(tokenBytes.subarray(0, Math.min(tokenBytes.length, slotSize)));
    for (let i = 0; i < numReplications; i++) {
      buf.set(slot, 4 + i * slotSize);
    }

    const threshold =
      ((((easiness & 63) << 1) + 1) << ((easiness >> 6) * 7 + 3)) >>> 0;

    let counter = 0;
    while (true) {
      buf[0] = counter & 0xff;
      buf[1] = (counter >>> 8) & 0xff;
      buf[2] = (counter >>> 16) & 0xff;
      buf[3] = (counter >>> 24) & 0xff;

      const digest = await self.crypto.subtle.digest("SHA-256", buf);
      const view = new DataView(digest);
      if (view.getUint32(0, false) <= threshold) {
        const prefixB64 = b64uEncode(buf.subarray(0, 4));
        self.postMessage({ ok: true, value: "1:" + tokenStr + ":" + prefixB64 });
        return;
      }
      counter = (counter + 1) >>> 0;
      if (counter === 0) {
        throw new Error("Hashcash search space exhausted");
      }
    }
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
`

async function solveHashcashInWorker(challenge: string): Promise<string> {
  const blob = new Blob([HASHCASH_WORKER_SOURCE], {
    type: "application/javascript",
  })
  const workerUrl = URL.createObjectURL(blob)
  const worker = new Worker(workerUrl)

  return new Promise<string>((resolve, reject) => {
    let settled = false
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      window.clearTimeout(timer)
      worker.terminate()
      URL.revokeObjectURL(workerUrl)
    }

    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("Transfer.it Hashcash challenge timed out"))
    }, HASHCASH_TIMEOUT_MS)

    worker.onmessage = (event: MessageEvent) => {
      if (settled) return
      settled = true
      cleanup()
      const data = event.data as
        { ok: true; value: string } | { ok: false; error?: string } | undefined
      if (data && data.ok && data.value) {
        resolve(data.value)
      } else {
        const errMsg = data && !data.ok ? data.error : undefined
        reject(new Error(errMsg || "Transfer.it Hashcash solver failed"))
      }
    }

    worker.onerror = (event: ErrorEvent) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(event.message || "Transfer.it Hashcash worker error"))
    }

    worker.postMessage(challenge)
  })
}

function buildCsUrl(offload: ClientOffload): string {
  const seq = csSeq++
  const pwParam = offload.pw_hash
    ? `&pw=${encodeURIComponent(offload.pw_hash)}`
    : ""
  return `${MEGA_CS_ENDPOINT}?id=${seq}&v=3&domain=transferit&x=${encodeURIComponent(offload.xh)}${pwParam}`
}

function formatMegaError(code: number): Error {
  return new Error(
    MEGA_ERROR_MESSAGES[code] ?? `Transfer.it API error (${code})`,
  )
}

async function requestCsBaseUrl(offload: ClientOffload): Promise<string> {
  const body = JSON.stringify([
    { a: "g", n: offload.node, pt: 1, g: 1, ssl: 1 },
  ])

  const postCs = (extraHeaders?: Record<string, string>) =>
    fetch(buildCsUrl(offload), {
      method: "POST",
      // text/plain avoids CORS preflight on initial public /cs calls
      headers: {
        "Content-Type": "text/plain",
        ...extraHeaders,
      },
      body,
    })

  let resp = await postCs()
  if (resp.status === 402) {
    const challenge = resp.headers.get("X-Hashcash")
    if (!challenge) {
      throw new Error("Transfer.it API returned 402 without X-Hashcash header")
    }
    const solution = await solveHashcashInWorker(challenge)
    resp = await postCs({ "X-Hashcash": solution })
  }

  if (!resp.ok) {
    throw new Error(
      `Transfer.it API HTTP ${resp.status} ${resp.statusText}`.trim(),
    )
  }

  const payload: unknown = await resp.json()
  if (typeof payload === "number") {
    throw formatMegaError(payload)
  }
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error("Transfer.it API returned unexpected response shape")
  }

  const first = payload[0] as unknown
  if (typeof first === "number") {
    throw formatMegaError(first)
  }
  if (
    !first ||
    typeof first !== "object" ||
    typeof (first as { g?: unknown }).g !== "string" ||
    !(first as { g: string }).g
  ) {
    throw new Error("Transfer.it API response missing direct URL")
  }

  return (first as { g: string }).g
}

function formatDirectUrl(baseUrl: string, filename: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "")
  return `${normalizedBase}/${encodeURIComponent(filename)}`
}

export async function mintTransferItDirectUrl(
  offload: ClientOffload,
  forceRefresh = false,
): Promise<string> {
  if (!offload?.xh || !offload?.node) {
    throw new Error("Invalid Transfer.it offload metadata")
  }

  const key = cacheKey(offload)
  if (forceRefresh) {
    evictCache(key)
  } else {
    const cached = gfsUrlCache.get(key)
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        return formatDirectUrl(cached.baseUrl, offload.filename)
      }
      evictCache(key)
    }
  }

  let pending = inFlightMints.get(key)
  if (!pending) {
    pending = requestCsBaseUrl(offload)
      .then((baseUrl) => {
        setCachedBaseUrl(key, baseUrl)
        return baseUrl
      })
      .finally(() => {
        inFlightMints.delete(key)
      })
    inFlightMints.set(key, pending)
  }

  const baseUrl = await pending
  return formatDirectUrl(baseUrl, offload.filename)
}

export async function fetchTransferItWithRetry(
  offload: ClientOffload,
  init?: RequestInit,
): Promise<Response> {
  const url = await mintTransferItDirectUrl(offload, false)
  let resp = await fetch(url, init)
  if (resp.status === 403 || resp.status === 404) {
    evictTransferItCache(offload)
    const freshUrl = await mintTransferItDirectUrl(offload, true)
    resp = await fetch(freshUrl, init)
  }
  return resp
}

function clickHiddenAnchor(url: string, target?: string, download?: string) {
  const a = document.createElement("a")
  a.href = url
  a.rel = "noreferrer"
  if (target) {
    a.target = target
  }
  if (download !== undefined) {
    a.download = download
  }
  a.style.display = "none"
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export async function triggerTransferItBrowserDownload(
  offload: ClientOffload,
  fallbackUrl: string,
): Promise<void> {
  try {
    // Force a fresh mint so the browser gets the full ~120s token window to connect.
    const directUrl = await mintTransferItDirectUrl(offload, true)
    clickHiddenAnchor(directUrl)
  } catch (err) {
    console.warn(
      "Transfer.it direct mint failed, falling back to proxy URL:",
      err,
    )
    // We are past an await, so the click's user activation is gone and window.open would be
    // popup-blocked. A download anchor in the current tab is not subject to the popup blocker.
    clickHiddenAnchor(fallbackUrl, undefined, offload.filename || "")
  }
}

export async function fetchTransferItOffloadForPath(
  path: string,
  password?: string,
  isShare = false,
): Promise<ClientOffload | undefined> {
  try {
    if (isShare) {
      const resp: Awaited<PResp<{ client_offload?: ClientOffload }>> =
        await r.post("/fs/get", {
          path,
          password: password || undefined,
        })
      const offload = resp?.data?.client_offload
      return resp?.code === 200 && isTransferItOffload(offload)
        ? offload
        : undefined
    }
    const resp: Awaited<PResp<ClientOffload>> = await r.post("/fs/other", {
      path,
      method: "transferit_offload",
      password: password || undefined,
      data: password ? { password } : undefined,
    })
    return resp?.code === 200 && isTransferItOffload(resp.data)
      ? resp.data
      : undefined
  } catch (err) {
    console.warn("Failed to fetch Transfer.it offload metadata:", err)
  }
  return undefined
}

export async function downloadTransferItByPath(options: {
  fsPath: string
  fallbackUrl: string
  filename?: string
  password?: string
  isShare?: boolean
}): Promise<void> {
  const offload = await fetchTransferItOffloadForPath(
    options.fsPath,
    options.password,
    Boolean(options.isShare),
  )
  if (isTransferItOffload(offload)) {
    await triggerTransferItBrowserDownload(offload, options.fallbackUrl)
    return
  }
  // User activation has expired across the async offload lookup, so use a hidden
  // download anchor rather than window.open to avoid popup blockers.
  clickHiddenAnchor(options.fallbackUrl, undefined, options.filename || "")
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  apng: "image/apng",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/typescript",
  xml: "application/xml",
  yml: "text/yaml",
  yaml: "text/yaml",
  csv: "text/csv",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  m2ts: "video/mp2t",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
  weba: "audio/webm",
  wma: "audio/x-ms-wma",
}

export function guessTransferItMimeType(
  filename: string,
  fallback = "application/octet-stream",
): string {
  const dot = filename.lastIndexOf(".")
  if (dot < 0) return fallback
  const ext = filename.slice(dot + 1).toLowerCase()
  if (ext === "ts" && fallback.startsWith("video/")) {
    return "video/mp2t"
  }
  return MIME_BY_EXT[ext] ?? fallback
}

export function isTransferItCapableProvider(
  provider?: string,
  obj?: { mount_details?: { driver_name?: string } },
): boolean {
  const p = obj?.mount_details?.driver_name || provider
  return p === "TransferIt" || p === "TransferItReplica" || p === "Alias"
}

export function createTransferItRetryLimiter(
  maxRetries = 2,
  windowMs = 15_000,
) {
  let timestamps: number[] = []
  return {
    canRetry(): boolean {
      const now = Date.now()
      timestamps = timestamps.filter((t) => now - t < windowMs)
      if (timestamps.length >= maxRetries) return false
      timestamps.push(now)
      return true
    },
    reset() {
      timestamps = []
    },
  }
}

export function clearMediaElementSources(media: HTMLMediaElement) {
  media.querySelectorAll("source").forEach((el) => el.remove())
}

export function setMediaElementSource(
  media: HTMLMediaElement,
  directUrl: string,
  mimeType: string,
  onSourceError?: () => void,
) {
  media.removeAttribute("src")
  clearMediaElementSources(media)
  const source = document.createElement("source")
  source.src = directUrl
  if (mimeType && mimeType !== "application/octet-stream") {
    source.type = mimeType
  }
  if (onSourceError) {
    source.addEventListener("error", onSourceError, { once: true })
  }
  media.appendChild(source)
  media.load()
}

export function restoreMediaPositionAndPlay(
  media: HTMLMediaElement,
  savedTime: number,
  shouldResume: boolean,
  playFn: () => unknown = () => media.play(),
): () => void {
  const onMetadata = () => {
    if (savedTime > 0) {
      const dur = media.duration
      media.currentTime =
        Number.isFinite(dur) && dur > 0 ? Math.min(savedTime, dur) : savedTime
    }
    if (shouldResume) {
      Promise.resolve(playFn()).catch(() => {})
    }
  }
  media.addEventListener("loadedmetadata", onMetadata, { once: true })
  return () => media.removeEventListener("loadedmetadata", onMetadata)
}

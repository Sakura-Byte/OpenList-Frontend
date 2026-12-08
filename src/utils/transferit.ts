import type { ClientOffload, PResp } from "~/types"
import { getPlatform } from "./compatibility"
import { notify } from "./notify"
import { r } from "./request"

// gfs tickets have no fixed lifetime (observed ~1 to ~9 minutes before new requests
// get 403), so keep the local cache short and treat 403/404 as "re-mint and retry".
const GFS_CACHE_TTL_MS = 75_000
const GFS_CACHE_MAX_ENTRIES = 500

interface CacheEntry {
  directUrl: string
  expiresAt: number
  gen: number
}

interface MintRespData {
  url: string
  base_url?: string
  filename?: string
  size?: number
  expires_in?: number
}

export class TransferItRateLimitError extends Error {
  readonly status = 429
  constructor(message: string) {
    super(message)
    this.name = "TransferItRateLimitError"
  }
}

const gfsUrlCache = new Map<string, CacheEntry>()
const inFlightMints = new Map<string, Promise<string>>()
const inFlightRefreshes = new Map<string, Promise<string>>()
// Bumped on every force refresh, so a plain mint that started earlier cannot overwrite
// a newer URL when it resolves later.
const mintGens = new Map<string, number>()

function cacheKey(offload: ClientOffload): string {
  return `${offload.path ?? ""}:${offload.filename}:${offload.size}`
}

function evictCache(key: string) {
  gfsUrlCache.delete(key)
}

function currentGen(key: string): number {
  return mintGens.get(key) ?? 0
}

function setCachedDirectUrl(key: string, directUrl: string, gen: number) {
  if (gen !== currentGen(key)) return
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
    directUrl,
    expiresAt: now + GFS_CACHE_TTL_MS,
    gen,
  })
}

export function evictTransferItCache(offload: ClientOffload) {
  evictCache(cacheKey(offload))
}

export function isTransferItOffload(
  offload?: ClientOffload | null,
): offload is ClientOffload {
  return Boolean(offload && offload.provider === "transferit" && offload.path)
}

// iOS/iPadOS WebKit suspends JS in background/PiP sessions, so media streams
// should use the proxy/CF Worker raw_url instead of short-lived gfs URLs.
export function shouldBypassTransferItMediaOffload(): boolean {
  return getPlatform() === "iOS"
}

async function requestServerMintUrl(
  offload: ClientOffload,
  forceRefresh: boolean,
): Promise<string> {
  const resp: Awaited<PResp<MintRespData>> = await r.post(
    "/fs/transferit/mint",
    {
      path: offload.path,
      password: offload.password || undefined,
      force_refresh: forceRefresh,
    },
  )
  if (resp?.code === 429) {
    throw new TransferItRateLimitError(
      resp.message || "Too many concurrent requests",
    )
  }
  if (resp?.code !== 200 || !resp?.data?.url) {
    throw new Error(resp?.message || "Failed to mint Transfer.it direct URL")
  }
  return resp.data.url
}

export async function mintTransferItDirectUrl(
  offload: ClientOffload,
  forceRefresh = false,
): Promise<string> {
  if (!offload?.path) {
    throw new Error("Invalid Transfer.it offload metadata")
  }

  if (forceRefresh) {
    return refreshTransferItDirectUrl(offload)
  }

  const key = cacheKey(offload)
  const cached = gfsUrlCache.get(key)
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      return cached.directUrl
    }
    evictCache(key)
  }

  const refreshing = inFlightRefreshes.get(key)
  if (refreshing) return refreshing

  let pending = inFlightMints.get(key)
  if (!pending) {
    const gen = currentGen(key)
    pending = requestServerMintUrl(offload, false)
      .then((directUrl) => {
        setCachedDirectUrl(key, directUrl, gen)
        // A force refresh may have landed meanwhile; prefer its newer URL.
        const latest = gfsUrlCache.get(key)
        return latest && latest.gen !== gen ? latest.directUrl : directUrl
      })
      .finally(() => {
        inFlightMints.delete(key)
      })
    inFlightMints.set(key, pending)
  }
  return pending
}

/**
 * Get a fresh gfs URL after `staleUrl` was rejected (403/404). Concurrent callers that saw
 * the same dead URL share one server round trip, and a caller whose URL was already
 * replaced gets the replacement without another mint.
 */
export function refreshTransferItDirectUrl(
  offload: ClientOffload,
  staleUrl?: string,
): Promise<string> {
  if (!offload?.path) {
    return Promise.reject(new Error("Invalid Transfer.it offload metadata"))
  }
  const key = cacheKey(offload)
  const cached = gfsUrlCache.get(key)
  if (
    staleUrl &&
    cached &&
    cached.directUrl !== staleUrl &&
    Date.now() < cached.expiresAt
  ) {
    return Promise.resolve(cached.directUrl)
  }
  const inFlight = inFlightRefreshes.get(key)
  if (inFlight) return inFlight

  const gen = currentGen(key) + 1
  mintGens.set(key, gen)
  evictCache(key)
  const pending = requestServerMintUrl(offload, true)
    .then((directUrl) => {
      setCachedDirectUrl(key, directUrl, gen)
      return directUrl
    })
    .finally(() => {
      inFlightRefreshes.delete(key)
    })
  inFlightRefreshes.set(key, pending)
  return pending
}

export function isTransferItTicketRejected(status: number): boolean {
  return status === 403 || status === 404
}

export async function fetchTransferItWithRetry(
  offload: ClientOffload,
  init?: RequestInit,
  maxRefreshes = 3,
): Promise<Response> {
  let url = await mintTransferItDirectUrl(offload, false)
  let resp = await fetch(url, init)
  for (
    let i = 0;
    i < maxRefreshes && isTransferItTicketRejected(resp.status);
    i++
  ) {
    try {
      await resp.body?.cancel()
    } catch {
      // Ignore body cancel failures
    }
    url = await refreshTransferItDirectUrl(offload, url)
    resp = await fetch(url, init)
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
    const directUrl = await mintTransferItDirectUrl(offload, false)
    clickHiddenAnchor(directUrl)
  } catch (err) {
    if (err instanceof TransferItRateLimitError) {
      notify.warning(err.message)
      return
    }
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
      if (resp?.code === 200 && offload) {
        const enriched: ClientOffload = {
          ...offload,
          path: offload.path || path,
          password: password || undefined,
        }
        return isTransferItOffload(enriched) ? enriched : undefined
      }
      return undefined
    }
    const resp: Awaited<PResp<ClientOffload>> = await r.post("/fs/other", {
      path,
      method: "transferit_offload",
      password: password || undefined,
      data: password ? { password } : undefined,
    })
    if (resp?.code === 200 && resp.data) {
      const enriched: ClientOffload = {
        ...resp.data,
        path: resp.data.path || path,
        password: password || undefined,
      }
      return isTransferItOffload(enriched) ? enriched : undefined
    }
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

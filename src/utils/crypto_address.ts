export type CryptoNetwork = "TRC20" | "EVM"

export interface CryptoAddressInfo {
  readonly address: string
  readonly network: CryptoNetwork
  readonly head: string
  readonly mid: string
  readonly tail: string
  readonly fingerprint: string
}

export interface ClipboardCopyResult {
  ok: boolean
  method: "clipboard" | "execCommand" | "failed"
  tampered: boolean
  domTampered?: boolean
  tamperedActual?: string
}

export type PasteCheckStatus =
  "empty" | "match" | "invisible_chars" | "whitespace_only" | "mismatch"

export interface PasteCheckResult {
  status: PasteCheckStatus
  actualFp?: string
}

export type ClipboardMonitorStatus =
  | "idle"
  | "monitoring"
  | "paused_blur"
  | "permission_denied"
  | "unsupported"
  | "tampered"

export interface ActiveClipboardGuardHandle {
  stop: () => void
  recheckNow: () => Promise<void>
}

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx]),
)

const INVISIBLE_CHAR_RE =
  /[\u200B-\u200D\u2060\uFEFF\u00AD\u202A-\u202E\u2066-\u2069]/
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/
const TRON_ADDR_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const CANDIDATE_ADDR_RE = /(0x[0-9a-fA-F]{40}|T[1-9A-HJ-NP-Za-km-z]{33})/g

function isAlphaNumAscii(ch: string | undefined): boolean {
  return Boolean(ch && /[0-9A-Za-z]/.test(ch))
}

/** Decode a Base58 string into big-endian bytes, or return null if invalid. */
export function decodeBase58(s: string): Uint8Array | null {
  if (!s) return null
  const bytes: number[] = [0]
  for (let i = 0; i < s.length; i++) {
    const val = BASE58_MAP.get(s[i])
    if (val === undefined) return null
    let carry = val
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58
      bytes[j] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
  }
  for (let i = 0; i < s.length && s[i] === "1"; i++) {
    bytes.push(0)
  }
  return new Uint8Array(bytes.reverse())
}

/** Verify TRC20 / Tron Base58 format and 25-byte mainnet prefix (0x41). */
export function isTronMainnetAddress(s: string): boolean {
  if (!TRON_ADDR_RE.test(s)) return false
  const decoded = decodeBase58(s)
  return Boolean(decoded && decoded.length === 25 && decoded[0] === 0x41)
}

function buildInfo(address: string, network: CryptoNetwork): CryptoAddressInfo {
  const head = address.slice(0, 6)
  const tail = address.slice(-6)
  const mid = address.slice(6, -6)
  return Object.freeze({
    address,
    network,
    head,
    mid,
    tail,
    fingerprint: `${head}…${tail}`,
  })
}

/**
 * Validate and classify a single crypto address (TRC20 or EVM).
 * Rejects invisible formatting/control chars or internal whitespace.
 */
export function detectCryptoAddress(raw: string): CryptoAddressInfo | null {
  if (!raw || typeof raw !== "string") return null
  if (INVISIBLE_CHAR_RE.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null

  if (EVM_ADDR_RE.test(trimmed)) {
    return buildInfo(trimmed, "EVM")
  }
  if (isTronMainnetAddress(trimmed)) {
    return buildInfo(trimmed, "TRC20")
  }
  return null
}

/**
 * Find validated TRC20/EVM addresses inside arbitrary plain text while ensuring
 * surrounding boundaries are not alphanumeric identifiers.
 */
export function findCryptoAddressesInText(
  text: string,
): Array<{ start: number; end: number; info: CryptoAddressInfo }> {
  const results: Array<{
    start: number
    end: number
    info: CryptoAddressInfo
  }> = []
  if (!text || INVISIBLE_CHAR_RE.test(text)) return results

  CANDIDATE_ADDR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CANDIDATE_ADDR_RE.exec(text)) !== null) {
    const start = match.index
    const raw = match[1]
    const end = start + raw.length
    if (isAlphaNumAscii(text[start - 1]) || isAlphaNumAscii(text[end])) {
      continue
    }
    const info = detectCryptoAddress(raw)
    if (info) {
      results.push({ start, end, info })
    }
  }
  return results
}

export function checkDomAddressIntegrity(
  domText: string | null | undefined,
  canonicalAddress: string,
): boolean {
  return (domText ?? "").trim() === canonicalAddress
}

function fallbackExecCopy(text: string): boolean {
  try {
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "true")
    textarea.style.position = "fixed"
    textarea.style.opacity = "0"
    textarea.style.pointerEvents = "none"
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

/**
 * Write canonical address via Clipboard API after verifying DOM text integrity.
 */
export async function secureCopyCryptoAddress(
  canonicalAddress: string,
  options?: {
    domText?: string | null
  },
): Promise<ClipboardCopyResult> {
  if (!detectCryptoAddress(canonicalAddress)) {
    return { ok: false, method: "failed", tampered: false }
  }

  if (
    options?.domText !== undefined &&
    !checkDomAddressIntegrity(options.domText, canonicalAddress)
  ) {
    return {
      ok: false,
      method: "failed",
      tampered: true,
      domTampered: true,
      tamperedActual: (options.domText ?? "").trim(),
    }
  }

  let method: ClipboardCopyResult["method"] = "failed"
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(canonicalAddress)
      method = "clipboard"
    } else if (fallbackExecCopy(canonicalAddress)) {
      method = "execCommand"
    }
  } catch {
    if (fallbackExecCopy(canonicalAddress)) {
      method = "execCommand"
    }
  }

  if (method === "failed") {
    return { ok: false, method: "failed", tampered: false }
  }

  return { ok: true, method, tampered: false }
}

// ---------------------------------------------------------------------------
// Sound alert (Web Audio synthesizer) & System Notification
// ---------------------------------------------------------------------------

let sharedAudioCtx: AudioContext | null = null

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as {
    AudioContext?: typeof AudioContext
    webkitAudioContext?: typeof AudioContext
  }
  return w.AudioContext || w.webkitAudioContext || null
}

/**
 * Call inside a user click gesture to unlock Web Audio playback before timers run.
 */
export function unlockAlertAudio(): boolean {
  try {
    const Ctor = getAudioContextCtor()
    if (!Ctor) return false
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new Ctor()
    }
    if (sharedAudioCtx.state === "suspended") {
      void sharedAudioCtx.resume()
    }
    return true
  } catch {
    return false
  }
}

/**
 * Play a distinct 3-pulse warning alarm (880Hz -> 660Hz -> 880Hz) + vibrate.
 */
export function playTamperAlertSound(): boolean {
  try {
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate([200, 100, 200, 100, 300])
    }
  } catch {
    /* ignore vibration restriction */
  }

  try {
    const Ctor = getAudioContextCtor()
    if (!Ctor) return false
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new Ctor()
    }
    if (sharedAudioCtx.state === "suspended") {
      void sharedAudioCtx.resume()
    }
    const ctx = sharedAudioCtx
    const now = ctx.currentTime
    const pulses = [
      { start: 0, dur: 0.16, freq: 880 },
      { start: 0.22, dur: 0.16, freq: 660 },
      { start: 0.44, dur: 0.24, freq: 880 },
    ]
    for (const p of pulses) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "triangle"
      osc.frequency.setValueAtTime(p.freq, now + p.start)
      gain.gain.setValueAtTime(0.0001, now + p.start)
      gain.gain.exponentialRampToValueAtTime(0.18, now + p.start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + p.start + p.dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + p.start)
      osc.stop(now + p.start + p.dur + 0.02)
    }
    return true
  } catch {
    return false
  }
}

export function getTamperNotificationPermission():
  NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported"
  }
  return Notification.permission
}

export async function requestTamperNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported"
  }
  if (Notification.permission === "granted") return "granted"
  try {
    return await Notification.requestPermission()
  } catch {
    return Notification.permission
  }
}

export function notifyTamperAlert(opts: { title: string; body: string }): {
  soundPlayed: boolean
  notificationSent: boolean
} {
  const soundPlayed = playTamperAlertSound()
  let notificationSent = false
  try {
    if (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      const n = new Notification(opts.title, {
        body: opts.body,
        tag: "ol-crypto-tamper",
        requireInteraction: true,
      })
      n.onclick = () => {
        try {
          window.focus()
          n.close()
        } catch {
          /* ignore focus restriction */
        }
      }
      notificationSent = true
    }
  } catch {
    /* ignore notification errors on constrained mobile webviews */
  }
  return { soundPlayed, notificationSent }
}

// ---------------------------------------------------------------------------
// Active Clipboard Monitor
// ---------------------------------------------------------------------------

/**
 * Actively read and monitor the clipboard after copying:
 * - Calls `navigator.clipboard.readText()` immediately (inside user gesture to
 *   request read permission if needed) and then polls every 350ms while the
 *   window has focus for up to `durationMs` (default 90s).
 * - Pauses cleanly when window blurs (`paused_blur`) and re-checks as soon as
 *   focus returns so switched-window clipper swaps are caught immediately.
 */
export function startActiveClipboardGuard(
  canonicalAddress: string,
  callbacks: {
    onStatus: (status: ClipboardMonitorStatus, checks: number) => void
    onTamper: (actual: string) => void
    durationMs?: number
  },
): ActiveClipboardGuardHandle {
  let stopped = false
  let checks = 0
  let pollTimer: number | undefined
  let endTimer: number | undefined
  let lastTamperedActual: string | null = null
  let currentStatus: ClipboardMonitorStatus = "idle"
  const durationMs = callbacks.durationMs ?? 90_000

  const emitStatus = (next: ClipboardMonitorStatus) => {
    if (stopped) return
    currentStatus = next
    callbacks.onStatus(next, checks)
  }

  const cleanup = () => {
    stopped = true
    if (pollTimer) {
      window.clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (endTimer) {
      window.clearTimeout(endTimer)
      endTimer = undefined
    }
    window.removeEventListener("focus", handleFocusReturn)
    window.removeEventListener("blur", handleWindowBlur)
    document.removeEventListener("visibilitychange", handleVisibility)
  }

  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
    emitStatus("unsupported")
    return {
      stop: cleanup,
      recheckNow: async () => undefined,
    }
  }

  const runReadCheck = async (allowUnfocused: boolean): Promise<boolean> => {
    if (stopped) return false
    if (!allowUnfocused && !document.hasFocus()) {
      if (currentStatus === "monitoring") {
        emitStatus("paused_blur")
      }
      return true
    }

    try {
      const actual = await navigator.clipboard.readText()
      if (stopped) return false
      checks += 1
      if (actual !== canonicalAddress) {
        emitStatus("tampered")
        if (actual !== lastTamperedActual) {
          lastTamperedActual = actual
          callbacks.onTamper(actual)
        }
        return true
      }
      emitStatus("monitoring")
      return true
    } catch (err) {
      if (stopped) return false
      const name = err instanceof DOMException ? err.name : ""
      if (
        !document.hasFocus() &&
        !allowUnfocused &&
        name === "NotAllowedError"
      ) {
        emitStatus("paused_blur")
        return true
      }
      emitStatus("permission_denied")
      if (pollTimer) {
        window.clearInterval(pollTimer)
        pollTimer = undefined
      }
      return false
    }
  }

  const startLoop = () => {
    if (stopped || pollTimer) return
    pollTimer = window.setInterval(() => {
      void runReadCheck(false)
    }, 350)
  }

  const handleFocusReturn = () => {
    if (stopped || currentStatus === "permission_denied") return
    void runReadCheck(true).then((ok) => {
      if (ok && !stopped) startLoop()
    })
  }

  const handleWindowBlur = () => {
    if (stopped) return
    if (currentStatus === "monitoring") {
      emitStatus("paused_blur")
    }
  }

  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      handleFocusReturn()
    } else {
      handleWindowBlur()
    }
  }

  window.addEventListener("focus", handleFocusReturn)
  window.addEventListener("blur", handleWindowBlur)
  document.addEventListener("visibilitychange", handleVisibility)

  endTimer = window.setTimeout(() => {
    if (pollTimer) {
      window.clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (!stopped && currentStatus !== "tampered") {
      emitStatus("idle")
    }
  }, durationMs)

  // Immediate check #1 inside caller's user gesture triggers clipboard-read permission prompt.
  void runReadCheck(true).then((ok) => {
    if (!ok || stopped) return
    startLoop()
    window.setTimeout(() => {
      if (!stopped) void runReadCheck(false)
    }, 150)
  })

  return {
    stop: cleanup,
    recheckNow: async () => {
      const ok = await runReadCheck(true)
      if (ok && !stopped) startLoop()
    },
  }
}

/** Compare pasted clipboard content strictly against the expected address. */
export function verifyPastedCryptoAddress(
  rawPasted: string,
  expected: string,
): PasteCheckResult {
  if (!rawPasted) {
    return { status: "empty" }
  }
  if (rawPasted === expected) {
    return { status: "match" }
  }
  if (INVISIBLE_CHAR_RE.test(rawPasted)) {
    return { status: "invisible_chars" }
  }
  const trimmed = rawPasted.trim()
  if (!trimmed) {
    return { status: "empty" }
  }
  if (trimmed === expected) {
    return { status: "whitespace_only" }
  }
  const actualFp =
    trimmed.length > 14
      ? `${trimmed.slice(0, 6)}…${trimmed.slice(-6)}`
      : trimmed
  return { status: "mismatch", actualFp }
}

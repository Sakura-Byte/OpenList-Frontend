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

async function isClipboardReadGranted(): Promise<boolean> {
  try {
    if (!navigator.permissions?.query) return false
    const status = await navigator.permissions.query({
      name: "clipboard-read" as PermissionName,
    })
    return status.state === "granted"
  } catch {
    return false
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/**
 * Best-effort anti-clipper copy:
 * 1. Verifies the canonical address format and checks DOM text integrity if provided.
 * 2. Writes via Clipboard API (bypassing DOM `copy` event hijackers).
 * 3. Runs silent delayed readback checks at 150ms and 650ms ONLY when
 *    `clipboard-read` permission is already granted (zero permission prompts).
 */
export async function secureCopyCryptoAddress(
  canonicalAddress: string,
  options?: {
    domText?: string | null
    onDelayedTamper?: (actual: string) => void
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

  if (navigator.clipboard?.readText && (await isClipboardReadGranted())) {
    try {
      await waitMs(150)
      const firstRead = await navigator.clipboard.readText()
      if (firstRead !== canonicalAddress) {
        return {
          ok: true,
          method,
          tampered: true,
          tamperedActual: firstRead,
        }
      }

      if (options?.onDelayedTamper) {
        window.setTimeout(async () => {
          try {
            const secondRead = await navigator.clipboard.readText()
            if (secondRead && secondRead !== canonicalAddress) {
              options.onDelayedTamper?.(secondRead)
            }
          } catch {
            /* ignore permission loss on background timer */
          }
        }, 500)
      }
    } catch {
      /* ignore readback denial */
    }
  }

  return { ok: true, method, tampered: false }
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

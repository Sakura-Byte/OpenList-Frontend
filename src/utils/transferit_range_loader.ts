import type { ClientOffload } from "~/types"
import {
  isTransferItOffload,
  isTransferItTicketRejected,
  mintTransferItDirectUrl,
  refreshTransferItDirectUrl,
  TransferItRateLimitError,
} from "./transferit"

export const TRANSFERIT_MULTITHREAD_STORAGE_KEY = "video_transferit_multithread"

const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024 // 2 MiB
const DEFAULT_CONCURRENCY = 6
const DEFAULT_AHEAD_CHUNKS = 12 // 24 MiB sliding ahead window
const DEFAULT_BEHIND_KEEP_CHUNKS = 2
// A request that delivers no bytes for this long (including time to first byte) is
// abandoned and re-issued on a new connection: gfs connections sometimes stall for
// tens of seconds while fresh ones complete in a few.
const CHUNK_STALL_TIMEOUT_MS = 10_000
// Hard cap per request; slow but steadily progressing transfers are left alone.
const CHUNK_FETCH_TIMEOUT_MS = 90_000
// Network errors, stalls and 5xx count against this; 403/404 (dead gfs ticket) do not.
const CHUNK_MAX_FAILURES = 4
// gfs tickets expire unpredictably; MEGA's own clients re-mint on every 403 without
// limit. Bound it per chunk so a broken server cannot loop forever.
const CHUNK_MAX_TICKET_REFRESHES = 8

class TransferItQuotaError extends Error {
  constructor() {
    super("Transfer.it bandwidth quota exceeded (HTTP 509)")
    this.name = "TransferItQuotaError"
  }
}

async function readBodyWithStallGuard(
  resp: Response,
  expectedLen: number,
  signal: AbortSignal,
  onStall: () => void,
): Promise<Uint8Array> {
  const body = resp.body
  if (!body) {
    return new Uint8Array(await resp.arrayBuffer())
  }
  const reader = body.getReader()
  const out = new Uint8Array(expectedLen)
  let filled = 0
  const extra: Uint8Array[] = []
  let timer = 0
  const arm = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(onStall, CHUNK_STALL_TIMEOUT_MS)
  }
  const onAbort = () => {
    reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", onAbort, { once: true })
  arm()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      arm()
      const room = expectedLen - filled
      if (value.byteLength <= room) {
        out.set(value, filled)
        filled += value.byteLength
      } else {
        if (room > 0) {
          out.set(value.subarray(0, room), filled)
          filled += room
        }
        extra.push(value)
      }
    }
  } finally {
    window.clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
  if (signal.aborted) {
    throw makeAbortError(signal.reason)
  }
  return filled === expectedLen ? out : out.subarray(0, filled)
}

export interface TransferItRangeLoaderOptions {
  chunkSize?: number
  concurrency?: number
  aheadChunks?: number
  behindKeepChunks?: number
}

interface PendingChunk {
  promise: Promise<Uint8Array>
  resolve: (data: Uint8Array) => void
  reject: (err: unknown) => void
  controller: AbortController
}

export function isTransferItMultiThreadEnabled(): boolean {
  if (typeof localStorage === "undefined") return true
  return localStorage.getItem(TRANSFERIT_MULTITHREAD_STORAGE_KEY) !== "false"
}

export function setTransferItMultiThreadEnabled(enabled: boolean): void {
  if (typeof localStorage === "undefined") return
  localStorage.setItem(TRANSFERIT_MULTITHREAD_STORAGE_KEY, String(enabled))
}

export function canMultiThreadTransferIt(
  offload?: ClientOffload | null,
): offload is ClientOffload {
  return Boolean(
    isTransferItOffload(offload) &&
    typeof offload.size === "number" &&
    offload.size > 0,
  )
}

export function composeTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  if (parentSignal?.aborted) {
    return { signal: parentSignal, cleanup: () => {} }
  }

  const hasAny =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function"
  const hasTimeout =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"

  if (hasAny && hasTimeout) {
    const timeoutSig = AbortSignal.timeout(timeoutMs)
    return {
      signal: parentSignal
        ? AbortSignal.any([parentSignal, timeoutSig])
        : timeoutSig,
      cleanup: () => {},
    }
  }

  // Fallback for Safari < 17.4 lacking AbortSignal.any / AbortSignal.timeout
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parentSignal?.reason)
  parentSignal?.addEventListener("abort", onParentAbort, { once: true })
  const timer = window.setTimeout(() => {
    controller.abort(new DOMException("Request timed out", "TimeoutError"))
  }, timeoutMs)

  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer)
      parentSignal?.removeEventListener("abort", onParentAbort)
    },
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  return new DOMException("Aborted", "AbortError")
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(makeAbortError(signal.reason))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(makeAbortError(signal.reason))
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(makeAbortError(signal.reason))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal.reason))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

export class TransferItMultiRangePrefetcher {
  readonly offload: ClientOffload
  readonly totalSize: number
  readonly chunkSize: number
  readonly concurrency: number
  readonly aheadChunks: number
  readonly behindKeepChunks: number
  readonly totalChunks: number

  private readonly chunks = new Map<number, Uint8Array>()
  private readonly pending = new Map<number, PendingChunk>()
  private queue: number[] = []
  private activeWorkers = 0
  private cursorChunk = 0
  private destroyed = false

  constructor(
    offload: ClientOffload,
    options: TransferItRangeLoaderOptions = {},
  ) {
    if (!canMultiThreadTransferIt(offload)) {
      throw new Error(
        "TransferItMultiRangePrefetcher requires a valid Transfer.it offload with known size",
      )
    }
    this.offload = offload
    this.totalSize = offload.size
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
    this.aheadChunks = Math.max(0, options.aheadChunks ?? DEFAULT_AHEAD_CHUNKS)
    this.behindKeepChunks = Math.max(
      0,
      options.behindKeepChunks ?? DEFAULT_BEHIND_KEEP_CHUNKS,
    )
    this.totalChunks = Math.ceil(this.totalSize / this.chunkSize)
  }

  private enqueueChunk(
    chunkIdx: number,
    prioritize: boolean,
  ): Promise<Uint8Array> {
    if (this.destroyed) {
      return Promise.reject(makeAbortError("Prefetcher destroyed"))
    }
    const cached = this.chunks.get(chunkIdx)
    if (cached) {
      return Promise.resolve(cached)
    }

    let entry = this.pending.get(chunkIdx)
    if (!entry) {
      const { promise, resolve, reject } = createDeferred<Uint8Array>()
      // Prevent spurious unhandled rejection logs on speculative background prefetches
      promise.catch(() => {})
      const controller = new AbortController()
      entry = { promise, resolve, reject, controller }
      this.pending.set(chunkIdx, entry)
      if (prioritize) {
        this.queue.unshift(chunkIdx)
      } else {
        this.queue.push(chunkIdx)
      }
    } else if (prioritize) {
      const qIdx = this.queue.indexOf(chunkIdx)
      if (qIdx > 0) {
        this.queue.splice(qIdx, 1)
        this.queue.unshift(chunkIdx)
      }
    }

    this.pump()
    return entry.promise
  }

  private pump(): void {
    while (
      !this.destroyed &&
      this.activeWorkers < this.concurrency &&
      this.queue.length > 0
    ) {
      const chunkIdx = this.queue.shift()!
      const entry = this.pending.get(chunkIdx)
      if (
        !entry ||
        entry.controller.signal.aborted ||
        this.chunks.has(chunkIdx)
      ) {
        continue
      }
      this.activeWorkers++
      void this.fetchChunk(chunkIdx, entry).finally(() => {
        this.activeWorkers--
        this.pump()
      })
    }
  }

  private async fetchChunk(
    chunkIdx: number,
    entry: PendingChunk,
  ): Promise<void> {
    const start = chunkIdx * this.chunkSize
    const end = Math.min(this.totalSize - 1, start + this.chunkSize - 1)
    const expectedLen = end - start + 1
    let failures = 0
    let refreshes = 0
    let staleUrl: string | undefined

    const abortEntry = () => {
      this.pending.delete(chunkIdx)
      entry.reject(makeAbortError(entry.controller.signal.reason))
    }

    for (;;) {
      if (this.destroyed || entry.controller.signal.aborted) {
        abortEntry()
        return
      }

      const { signal: timeoutSignal, cleanup } = composeTimeoutSignal(
        entry.controller.signal,
        CHUNK_FETCH_TIMEOUT_MS,
      )
      const stallController = new AbortController()
      const onTimeoutAbort = () => stallController.abort(timeoutSignal.reason)
      timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true })
      const signal = stallController.signal
      let stalled = false
      const onStall = () => {
        stalled = true
        stallController.abort(
          new DOMException("Chunk request stalled", "TimeoutError"),
        )
      }
      // Guard time-to-first-byte as well as gaps between body reads.
      let ttfbTimer = window.setTimeout(onStall, CHUNK_STALL_TIMEOUT_MS)
      const done = () => {
        window.clearTimeout(ttfbTimer)
        timeoutSignal.removeEventListener("abort", onTimeoutAbort)
        cleanup()
      }

      let ticketRejected = false
      try {
        const directUrl = staleUrl
          ? await refreshTransferItDirectUrl(this.offload, staleUrl)
          : await mintTransferItDirectUrl(this.offload, false)
        if (this.destroyed || entry.controller.signal.aborted) {
          done()
          abortEntry()
          return
        }
        window.clearTimeout(ttfbTimer)
        ttfbTimer = window.setTimeout(onStall, CHUNK_STALL_TIMEOUT_MS)

        const resp = await fetch(directUrl, {
          headers: { Range: `bytes=${start}-${end}` },
          signal,
        })
        window.clearTimeout(ttfbTimer)

        if (isTransferItTicketRejected(resp.status)) {
          try {
            await resp.body?.cancel()
          } catch {
            // Ignore body cancel failures
          }
          ticketRejected = true
          staleUrl = directUrl
          throw new Error(`gfs ticket rejected with HTTP ${resp.status}`)
        }
        staleUrl = undefined
        if (resp.status === 509) {
          try {
            await resp.body?.cancel()
          } catch {
            // Ignore body cancel failures
          }
          throw new TransferItQuotaError()
        }
        if (
          resp.status !== 206 &&
          !(
            resp.status === 200 &&
            start === 0 &&
            this.totalSize <= this.chunkSize
          )
        ) {
          try {
            await resp.body?.cancel()
          } catch {
            // Ignore body cancel failures
          }
          throw new Error(
            `Unexpected HTTP ${resp.status} for byte range ${start}-${end}`,
          )
        }

        const data = await readBodyWithStallGuard(
          resp,
          expectedLen,
          signal,
          onStall,
        )
        done()
        if (this.destroyed || entry.controller.signal.aborted) {
          abortEntry()
          return
        }
        if (data.byteLength < expectedLen) {
          throw new Error(
            `Short read for byte range ${start}-${end}: ${data.byteLength}/${expectedLen}`,
          )
        }

        this.chunks.set(chunkIdx, data)
        this.pending.delete(chunkIdx)
        entry.resolve(data)
        this.evictFarChunks(this.cursorChunk)
        return
      } catch (err) {
        done()
        if (this.destroyed || entry.controller.signal.aborted) {
          abortEntry()
          return
        }
        if (err instanceof TransferItQuotaError) {
          this.pending.delete(chunkIdx)
          entry.reject(err)
          return
        }

        let delayMs: number
        if (ticketRejected) {
          refreshes++
          if (refreshes > CHUNK_MAX_TICKET_REFRESHES) {
            this.pending.delete(chunkIdx)
            entry.reject(
              new Error(
                `Transfer.it chunk ${chunkIdx}: gfs kept rejecting fresh tickets`,
                { cause: err },
              ),
            )
            return
          }
          // First refresh is immediate; back off if fresh tickets keep failing.
          delayMs = refreshes <= 1 ? 0 : Math.min(4000, 250 * 2 ** refreshes)
        } else {
          failures++
          if (failures >= CHUNK_MAX_FAILURES) {
            this.pending.delete(chunkIdx)
            entry.reject(
              new Error(`Transfer.it chunk ${chunkIdx} failed`, { cause: err }),
            )
            return
          }
          if (err instanceof TransferItRateLimitError) {
            delayMs = 1500 * failures
          } else {
            // A stalled connection is retried right away on a new one.
            delayMs = stalled ? 0 : 300 * failures
          }
        }
        if (delayMs > 0) {
          try {
            await sleepWithSignal(delayMs, entry.controller.signal)
          } catch (sleepErr) {
            this.pending.delete(chunkIdx)
            entry.reject(makeAbortError(sleepErr))
            return
          }
        }
      }
    }
  }

  private evictFarChunks(anchorChunk: number): void {
    const minKeep = anchorChunk - this.behindKeepChunks
    const maxKeep = anchorChunk + this.aheadChunks + 4
    for (const key of this.chunks.keys()) {
      if (key < minKeep || key > maxKeep) {
        this.chunks.delete(key)
      }
    }
  }

  private schedulePrefetch(fromChunk: number): void {
    if (this.destroyed) return
    this.evictFarChunks(this.cursorChunk)
    const maxChunk = Math.min(
      this.totalChunks - 1,
      fromChunk + this.aheadChunks,
    )
    for (let idx = Math.max(0, fromChunk); idx <= maxChunk; idx++) {
      if (!this.chunks.has(idx) && !this.pending.has(idx)) {
        void this.enqueueChunk(idx, false)
      }
    }
  }

  seek(byteOffset: number): void {
    if (this.destroyed) return
    const clamped = Math.max(0, Math.min(this.totalSize, byteOffset))
    const targetChunk = Math.min(
      Math.max(0, this.totalChunks - 1),
      Math.floor(clamped / this.chunkSize),
    )
    this.cursorChunk = targetChunk

    const minKeep = targetChunk - 1
    const maxKeep = targetChunk + this.aheadChunks + 2
    this.queue = this.queue.filter((idx) => idx >= minKeep && idx <= maxKeep)

    for (const [idx, entry] of this.pending) {
      if (idx < minKeep || idx > maxKeep) {
        this.pending.delete(idx)
        entry.controller.abort(new DOMException("Seeked away", "AbortError"))
        entry.reject(makeAbortError(entry.controller.signal.reason))
      }
    }

    this.evictFarChunks(targetChunk)
    this.schedulePrefetch(targetChunk)
  }

  async readBytes(
    offset: number,
    maxLen: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (this.destroyed) {
      throw makeAbortError("Prefetcher destroyed")
    }
    if (offset < 0 || offset >= this.totalSize || maxLen <= 0) {
      return new Uint8Array(0)
    }

    const chunkIdx = Math.floor(offset / this.chunkSize)
    const offsetInChunk = offset - chunkIdx * this.chunkSize
    this.cursorChunk = chunkIdx
    this.schedulePrefetch(chunkIdx + 1)

    const chunkPromise = this.enqueueChunk(chunkIdx, true)
    const chunk = await raceWithAbort(chunkPromise, signal)
    if (offsetInChunk >= chunk.byteLength) {
      return new Uint8Array(0)
    }
    const sliceEnd = Math.min(chunk.byteLength, offsetInChunk + maxLen)
    return chunk.subarray(offsetInChunk, sliceEnd)
  }

  async readInto(
    offset: number,
    target: Uint8Array,
    signal?: AbortSignal,
  ): Promise<number> {
    const slice = await this.readBytes(offset, target.byteLength, signal)
    if (slice.byteLength === 0) return 0
    target.set(slice, 0)
    return slice.byteLength
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.queue = []
    for (const [idx, entry] of this.pending) {
      this.pending.delete(idx)
      entry.controller.abort(new DOMException("Destroyed", "AbortError"))
      entry.reject(makeAbortError(entry.controller.signal.reason))
    }
    this.chunks.clear()
  }
}

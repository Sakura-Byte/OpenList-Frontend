import type { ClientOffload } from "~/types"
import { evictTransferItCache, mintTransferItDirectUrl } from "./transferit"

export const TRANSFERIT_MULTITHREAD_STORAGE_KEY = "video_transferit_multithread"

const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024 // 2 MiB
const DEFAULT_CONCURRENCY = 4
const DEFAULT_AHEAD_CHUNKS = 12 // 24 MiB sliding ahead window
const DEFAULT_BEHIND_KEEP_CHUNKS = 2
const CHUNK_FETCH_TIMEOUT_MS = 25_000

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
    offload &&
    offload.provider === "transferit" &&
    offload.xh &&
    offload.node &&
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
    let forceFresh = false

    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.destroyed || entry.controller.signal.aborted) {
        this.pending.delete(chunkIdx)
        entry.reject(makeAbortError(entry.controller.signal.reason))
        return
      }

      const { signal, cleanup } = composeTimeoutSignal(
        entry.controller.signal,
        CHUNK_FETCH_TIMEOUT_MS,
      )

      try {
        const directUrl = await mintTransferItDirectUrl(
          this.offload,
          forceFresh,
        )
        if (this.destroyed || entry.controller.signal.aborted) {
          cleanup()
          this.pending.delete(chunkIdx)
          entry.reject(makeAbortError(entry.controller.signal.reason))
          return
        }

        let resp = await fetch(directUrl, {
          headers: { Range: `bytes=${start}-${end}` },
          signal,
        })

        if (resp.status === 403 || resp.status === 404) {
          try {
            await resp.body?.cancel()
          } catch {
            // Ignore body cancel failures
          }
          evictTransferItCache(this.offload)
          if (!forceFresh) {
            forceFresh = true
            const freshUrl = await mintTransferItDirectUrl(this.offload, true)
            resp = await fetch(freshUrl, {
              headers: { Range: `bytes=${start}-${end}` },
              signal,
            })
          }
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

        const raw = new Uint8Array(await resp.arrayBuffer())
        cleanup()

        const data =
          raw.byteLength > expectedLen ? raw.subarray(0, expectedLen) : raw
        if (this.destroyed || entry.controller.signal.aborted) {
          this.pending.delete(chunkIdx)
          entry.reject(makeAbortError(entry.controller.signal.reason))
          return
        }

        this.chunks.set(chunkIdx, data)
        this.pending.delete(chunkIdx)
        entry.resolve(data)
        this.evictFarChunks(this.cursorChunk)
        return
      } catch (err) {
        cleanup()
        if (this.destroyed || entry.controller.signal.aborted) {
          this.pending.delete(chunkIdx)
          entry.reject(makeAbortError(entry.controller.signal.reason))
          return
        }
        if (
          err instanceof DOMException &&
          (err.name === "TimeoutError" || err.name === "AbortError")
        ) {
          // Retry transient timeouts on the remaining attempts
        }
        if (attempt >= 2) {
          this.pending.delete(chunkIdx)
          entry.reject(
            new Error(`Transfer.it chunk ${chunkIdx} failed`, { cause: err }),
          )
          return
        }
        try {
          await sleepWithSignal(
            attempt === 0 ? 250 : 600,
            entry.controller.signal,
          )
        } catch (sleepErr) {
          this.pending.delete(chunkIdx)
          entry.reject(makeAbortError(sleepErr))
          return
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

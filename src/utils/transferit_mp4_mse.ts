import type { ClientOffload } from "~/types"
import type { ISOFile, Movie } from "mp4box"
import { clearMediaElementSources } from "./transferit"
import {
  canMultiThreadTransferIt,
  isTransferItMultiThreadEnabled,
  TransferItMultiRangePrefetcher,
} from "./transferit_range_loader"

const MSE_SUPPORTED_EXTS = new Set(["mp4", "m4v", "mov"])
const MIN_MSE_FILE_SIZE = 4 * 1024 * 1024 // 4 MiB
const MAX_MOOV_PROBE_BYTES = 36 * 1024 * 1024 // 36 MiB
const FEED_SLICE_BYTES = 2 * 1024 * 1024 // 2 MiB
const AHEAD_BUFFER_HIGH_SEC = 35
const AHEAD_BUFFER_LOW_SEC = 20
// Cap the forward buffer by bytes too: a 70 Mbps file would otherwise queue ~300 MB,
// past Safari's SourceBuffer quota.
const AHEAD_BUFFER_MAX_BYTES = 120 * 1024 * 1024
const AHEAD_BUFFER_MIN_SEC = 6
const BACK_BUFFER_EVICT_TRIGGER_SEC = 45
const BACK_BUFFER_KEEP_SEC = 30
const PREFETCH_CONCURRENCY = 6
// Consecutive failed reads (each already retried inside the prefetcher) before the
// session gives up on direct gfs access; ~1.5 min with the backoff below.
const MAX_CONSECUTIVE_READ_FAILURES = 8
const QUOTA_WAIT_MAX_MS = 120_000

export interface TransferItMp4MseOptions {
  video: HTMLMediaElement
  offload: ClientOffload
  initialTime?: number
  onUnsupportedCodec: (reason: string) => void
  /** The file cannot be handled by the MP4 parser (structure or metadata). */
  onFallbackNative: (err: unknown) => void
  /** Direct gfs reads keep failing; playback should move to the server proxy. */
  onStreamFailure?: (err: unknown) => void
}

export interface TransferItMp4MseHandle {
  destroy: () => void
}

interface TrackPipeline {
  id: number
  sourceBuffer: SourceBuffer
  queue: Promise<void>
  ended: boolean
}

export function canUseTransferItMp4Mse(
  offload: ClientOffload | undefined,
  fileExt: string,
): boolean {
  return Boolean(
    canMultiThreadTransferIt(offload) &&
    isTransferItMultiThreadEnabled() &&
    MSE_SUPPORTED_EXTS.has(fileExt.toLowerCase()) &&
    offload.size >= MIN_MSE_FILE_SIZE &&
    typeof window !== "undefined" &&
    typeof window.MediaSource !== "undefined" &&
    typeof window.MediaSource.isTypeSupported === "function",
  )
}

function getBufferedAheadSec(video: HTMLMediaElement): number {
  const now = video.currentTime
  const buffered = video.buffered
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i)
    const end = buffered.end(i)
    if (now >= start - 0.5 && now <= end) {
      return Math.max(0, end - now)
    }
  }
  return 0
}

function isTimeBuffered(
  video: HTMLMediaElement,
  timeSec: number,
  tolerance = 0.5,
): boolean {
  const buffered = video.buffered
  for (let i = 0; i < buffered.length; i++) {
    if (
      timeSec >= buffered.start(i) - tolerance &&
      timeSec <= buffered.end(i) - 0.1
    ) {
      return true
    }
  }
  return false
}

function waitForUpdateEnd(sb: SourceBuffer): Promise<void> {
  if (!sb.updating) return Promise.resolve()
  return new Promise<void>((resolve) => {
    sb.addEventListener("updateend", () => resolve(), { once: true })
  })
}

function isAbortLike(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  )
}

function readRetryDelayMs(failures: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.max(0, failures - 1))
}

interface BoxHeader {
  type: string
  start: number
  headerSize: number
  size: number
}

function readBoxHeader(
  bytes: Uint8Array,
  pos: number,
  limit: number,
): BoxHeader | null {
  if (pos + 8 > limit) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let size = view.getUint32(pos)
  let headerSize = 8
  const type = String.fromCharCode(
    bytes[pos + 4],
    bytes[pos + 5],
    bytes[pos + 6],
    bytes[pos + 7],
  )
  if (size === 1) {
    if (pos + 16 > limit) return null
    size = view.getUint32(pos + 8) * 2 ** 32 + view.getUint32(pos + 12)
    headerSize = 16
  } else if (size === 0) {
    size = limit - pos
  }
  if (size < headerSize) return null
  return { type, start: pos, headerSize, size }
}

/**
 * If a top-level moov box starts inside `bytes` but extends past its end, returns the
 * moov end offset relative to the start of `bytes`; otherwise 0.
 */
function findIncompleteMoovEnd(bytes: Uint8Array): number {
  let pos = 0
  while (pos < bytes.byteLength) {
    const box = readBoxHeader(bytes, pos, bytes.byteLength)
    if (!box || !/^[\x20-\x7e]{4}$/.test(box.type)) return 0
    const end = pos + box.size
    if (end > bytes.byteLength) {
      return box.type === "moov" ? end : 0
    }
    pos = end
  }
  return 0
}

/**
 * Renames moov/udta and moov/trak/udta boxes to `free` in place. User data is not
 * needed for MSE, and MP4Box 2.x rejects some vendor atoms in it (for example Adobe's
 * ©TIM/©TSC/©TSZ timecode atoms) by abandoning the whole moov.
 */
function neutralizeMoovUserData(bytes: Uint8Array): void {
  const free = [0x66, 0x72, 0x65, 0x65] // "free"
  const patchChildren = (from: number, to: number, depth: number) => {
    let pos = from
    while (pos < to) {
      const box = readBoxHeader(bytes, pos, to)
      if (!box || pos + box.size > to) return
      if (box.type === "udta") {
        bytes.set(free, pos + 4)
      } else if (box.type === "trak" && depth === 0) {
        patchChildren(pos + box.headerSize, pos + box.size, depth + 1)
      }
      pos += box.size
    }
  }
  let pos = 0
  while (pos < bytes.byteLength) {
    const box = readBoxHeader(bytes, pos, bytes.byteLength)
    if (!box || !/^[\x20-\x7e]{4}$/.test(box.type)) return
    const end = pos + box.size
    if (end > bytes.byteLength) return
    if (box.type === "moov") {
      patchChildren(pos + box.headerSize, end, 0)
    }
    pos = end
  }
}

function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let off = 0
  for (const part of parts) {
    out.set(part, off)
    off += part.byteLength
  }
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function startTransferItMp4Mse(
  options: TransferItMp4MseOptions,
): TransferItMp4MseHandle {
  const { video, offload, initialTime = 0 } = options
  let destroyed = false
  let moovReady = false
  let seekGen = 0
  let feedOffset = 0
  let EOFReached = false
  let lastEvictTime = 0
  let aheadHighSec = AHEAD_BUFFER_HIGH_SEC
  let aheadLowSec = AHEAD_BUFFER_LOW_SEC
  let objectUrl = ""
  let mp4boxfile: ISOFile<TrackPipeline> | null = null
  let prefetcher: TransferItMultiRangePrefetcher | null = null
  let mediaSource: MediaSource | null = null
  let seekAbort = new AbortController()
  const sessionAbort = new AbortController()
  const trackPipelines = new Map<number, TrackPipeline>()
  let wakeResolve: (() => void) | null = null

  const wakePump = () => {
    const fn = wakeResolve
    wakeResolve = null
    fn?.()
  }

  const waitForWake = (signal: AbortSignal): Promise<void> => {
    if (destroyed || signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done)
        if (wakeResolve === done) wakeResolve = null
        resolve()
      }
      wakeResolve = done
      signal.addEventListener("abort", done, { once: true })
    })
  }

  const enqueueTrackOp = (
    pipeline: TrackPipeline,
    gen: number,
    fn: () => Promise<void>,
  ) => {
    pipeline.queue = pipeline.queue
      .then(async () => {
        if (destroyed || gen !== seekGen) return
        if (!mediaSource || mediaSource.readyState !== "open") return
        await waitForUpdateEnd(pipeline.sourceBuffer)
        if (destroyed || gen !== seekGen) return
        if (!mediaSource || mediaSource.readyState !== "open") return
        await fn()
      })
      .catch((err) => {
        if (!destroyed && gen === seekGen) {
          console.warn("Transfer.it MSE SourceBuffer operation error:", err)
        }
      })
  }

  const appendWithQuotaRetry = async (
    pipeline: TrackPipeline,
    data: ArrayBuffer,
  ): Promise<void> => {
    const sb = pipeline.sourceBuffer
    const doAppend = async () => {
      await waitForUpdateEnd(sb)
      if (destroyed || !mediaSource || mediaSource.readyState !== "open") return
      sb.appendBuffer(data)
      await waitForUpdateEnd(sb)
    }

    const startedAt = Date.now()
    for (;;) {
      try {
        await doAppend()
        return
      } catch (err) {
        if (!(
          err instanceof DOMException && err.name === "QuotaExceededError"
        )) {
          throw err
        }
        if (Date.now() - startedAt > QUOTA_WAIT_MAX_MS) throw err
        // Free played data, then wait for playback to move before retrying, instead of
        // dropping the segment (which leaves a permanent gap).
        const removeEnd = Math.max(0, video.currentTime - 5)
        if (removeEnd > 0 && sb.buffered.length > 0) {
          await waitForUpdateEnd(sb)
          if (destroyed || !mediaSource || mediaSource.readyState !== "open") {
            return
          }
          sb.remove(0, removeEnd)
          await waitForUpdateEnd(sb)
        }
        aheadHighSec = Math.max(
          AHEAD_BUFFER_MIN_SEC,
          Math.min(aheadHighSec, getBufferedAheadSec(video) * 0.8),
        )
        aheadLowSec = Math.max(AHEAD_BUFFER_MIN_SEC / 2, aheadHighSec * 0.6)
        await new Promise((r) => setTimeout(r, 1000))
        if (destroyed || !mediaSource || mediaSource.readyState !== "open") {
          return
        }
      }
    }
  }

  const tryEndOfStream = () => {
    if (destroyed || !mediaSource || mediaSource.readyState !== "open") return
    const pipelines = [...trackPipelines.values()]
    if (pipelines.length === 0 || !pipelines.every((p) => p.ended)) return
    const myGen = seekGen
    void Promise.all(pipelines.map((p) => p.queue)).then(() => {
      if (destroyed || myGen !== seekGen) return
      if (mediaSource && mediaSource.readyState === "open") {
        try {
          mediaSource.endOfStream()
        } catch {
          // Ignore if already ended or closed
        }
      }
    })
  }

  const onTimeUpdate = () => {
    if (!moovReady || destroyed) return
    if (getBufferedAheadSec(video) < aheadLowSec) {
      wakePump()
    }
  }

  const onSeeking = () => {
    if (destroyed || !moovReady || !mp4boxfile || !prefetcher) return
    if (isTimeBuffered(video, video.currentTime, 0.5)) return

    const gen = ++seekGen
    EOFReached = false
    seekAbort.abort(new DOMException("Seeked", "AbortError"))
    seekAbort = new AbortController()

    for (const pipeline of trackPipelines.values()) {
      pipeline.ended = false
      const sb = pipeline.sourceBuffer
      pipeline.queue = pipeline.queue.then(async () => {
        if (destroyed || gen !== seekGen) return
        if (!mediaSource || mediaSource.readyState !== "open") return
        await waitForUpdateEnd(sb)
        if (destroyed || gen !== seekGen) return
        if (!mediaSource || mediaSource.readyState !== "open") return
        try {
          sb.abort()
        } catch {
          // Ignore abort errors when idle
        }
      })
    }

    const seekRes = mp4boxfile.seek(Math.max(0, video.currentTime), true)
    feedOffset = seekRes.offset
    prefetcher.seek(feedOffset)
    wakePump()
  }

  const cleanup = () => {
    if (destroyed) return
    destroyed = true
    wakePump()
    video.removeEventListener("timeupdate", onTimeUpdate)
    video.removeEventListener("seeking", onSeeking)
    sessionAbort.abort(new DOMException("Destroyed", "AbortError"))
    seekAbort.abort(new DOMException("Destroyed", "AbortError"))
    try {
      mp4boxfile?.stop()
    } catch {
      // Ignore stop error
    }
    mp4boxfile = null
    prefetcher?.destroy()
    prefetcher = null
    trackPipelines.clear()
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl)
      objectUrl = ""
    }
    mediaSource = null
  }

  const failUnsupported = (reason: string) => {
    if (destroyed) return
    cleanup()
    options.onUnsupportedCodec(reason)
  }

  const failFallback = (err: unknown) => {
    if (destroyed) return
    cleanup()
    options.onFallbackNative(err)
  }

  const failStream = (err: unknown) => {
    if (destroyed) return
    cleanup()
    if (options.onStreamFailure) {
      options.onStreamFailure(err)
    } else {
      options.onFallbackNative(err)
    }
  }

  // Reads through the prefetcher, retrying with backoff on failures. Returns null when
  // the read was aborted (seek/destroy) and the caller should re-check its state.
  let consecutiveReadFailures = 0
  const readWithRetry = async (
    offset: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | null> => {
    for (;;) {
      if (destroyed || signal.aborted || !prefetcher) return null
      try {
        const bytes = await prefetcher.readBytes(
          offset,
          FEED_SLICE_BYTES,
          signal,
        )
        consecutiveReadFailures = 0
        return bytes
      } catch (err) {
        if (destroyed || signal.aborted || isAbortLike(err)) return null
        consecutiveReadFailures++
        console.warn(
          `Transfer.it read at ${offset} failed (${consecutiveReadFailures}/${MAX_CONSECUTIVE_READ_FAILURES}):`,
          err,
        )
        if (consecutiveReadFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
          throw err
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            done,
            readRetryDelayMs(consecutiveReadFailures),
          )
          function done() {
            clearTimeout(timer)
            signal.removeEventListener("abort", done)
            resolve()
          }
          signal.addEventListener("abort", done, { once: true })
        })
      }
    }
  }

  const run = async () => {
    const { createFile, MP4BoxBuffer } = await import("mp4box")
    if (destroyed) return

    prefetcher = new TransferItMultiRangePrefetcher(offload, {
      chunkSize: FEED_SLICE_BYTES,
      concurrency: PREFETCH_CONCURRENCY,
      aheadChunks: 12,
    })

    mediaSource = new MediaSource()
    objectUrl = URL.createObjectURL(mediaSource)

    const sourceOpenPromise = new Promise<void>((resolve, reject) => {
      if (!mediaSource) {
        reject(new Error("Missing MediaSource"))
        return
      }
      if (mediaSource.readyState === "open") {
        resolve()
        return
      }
      const onOpen = () => {
        cleanupListeners()
        resolve()
      }
      const onAbort = () => {
        cleanupListeners()
        reject(new DOMException("Aborted", "AbortError"))
      }
      const cleanupListeners = () => {
        mediaSource?.removeEventListener("sourceopen", onOpen)
        sessionAbort.signal.removeEventListener("abort", onAbort)
      }
      mediaSource.addEventListener("sourceopen", onOpen, { once: true })
      sessionAbort.signal.addEventListener("abort", onAbort, { once: true })
    })

    clearMediaElementSources(video)
    video.src = objectUrl
    video.addEventListener("timeupdate", onTimeUpdate)
    video.addEventListener("seeking", onSeeking)

    await sourceOpenPromise
    if (destroyed || !mediaSource) return

    const file = createFile(false) as ISOFile<TrackPipeline>
    mp4boxfile = file

    file.onError = (mod, msg) => {
      if (destroyed) return
      if (!moovReady) {
        failFallback(new Error(`MP4Box ${mod}: ${msg}`))
      } else {
        console.warn(`Transfer.it MP4Box warning (${mod}):`, msg)
      }
    }

    file.onReady = (info: Movie) => {
      if (destroyed || !mediaSource || mediaSource.readyState !== "open") return

      const supportedVideo = info.videoTracks.find((t) =>
        MediaSource.isTypeSupported(`video/mp4; codecs="${t.codec}"`),
      )
      if (info.videoTracks.length > 0 && !supportedVideo) {
        failUnsupported(`Unsupported video codec: ${info.videoTracks[0].codec}`)
        return
      }

      const supportedAudio = info.audioTracks.find((t) =>
        MediaSource.isTypeSupported(`audio/mp4; codecs="${t.codec}"`),
      )
      if (info.audioTracks.length > 0 && !supportedAudio) {
        failUnsupported(`Unsupported audio codec: ${info.audioTracks[0].codec}`)
        return
      }

      const selectedTracks = [supportedVideo, supportedAudio].filter(
        (t): t is NonNullable<typeof t> => Boolean(t),
      )
      if (selectedTracks.length === 0) {
        failFallback(new Error("No video or audio tracks found in MP4"))
        return
      }

      if (
        Number.isFinite(info.duration) &&
        Number.isFinite(info.timescale) &&
        info.timescale > 0
      ) {
        const durationSec = info.duration / info.timescale
        mediaSource.duration = durationSec
        if (durationSec > 0 && offload.size > 0) {
          const bytesPerSec = offload.size / durationSec
          aheadHighSec = Math.max(
            AHEAD_BUFFER_MIN_SEC,
            Math.min(
              AHEAD_BUFFER_HIGH_SEC,
              AHEAD_BUFFER_MAX_BYTES / bytesPerSec,
            ),
          )
          aheadLowSec = Math.max(
            AHEAD_BUFFER_MIN_SEC / 2,
            Math.min(AHEAD_BUFFER_LOW_SEC, aheadHighSec * 0.6),
          )
        }
      }

      for (const track of selectedTracks) {
        const isVideo = info.videoTracks.includes(track)
        const mime = `${isVideo ? "video" : "audio"}/mp4; codecs="${track.codec}"`
        const sb = mediaSource.addSourceBuffer(mime)
        const pipeline: TrackPipeline = {
          id: track.id,
          sourceBuffer: sb,
          queue: Promise.resolve(),
          ended: false,
        }
        trackPipelines.set(track.id, pipeline)
        file.setSegmentOptions(track.id, pipeline, {
          nbSamples: 200,
          rapAlignement: true,
          normalizeAudioSampleEntriesForMSE: true,
        })
      }

      const initSegs = file.initializeSegmentation("per-track")
      const gen = seekGen
      for (const seg of initSegs) {
        const pipeline = trackPipelines.get(seg.id)
        if (!pipeline) continue
        enqueueTrackOp(pipeline, gen, () =>
          appendWithQuotaRetry(pipeline, seg.buffer),
        )
      }

      moovReady = true
      const startPos = initialTime > 0 ? initialTime : 0
      const seekRes = file.seek(startPos, true)
      file.start()
      feedOffset = seekRes.offset
      prefetcher?.seek(feedOffset)
    }

    file.onSegment = (id, pipeline, buffer, nextSample, last) => {
      if (destroyed) return
      const gen = seekGen
      enqueueTrackOp(pipeline, gen, async () => {
        await appendWithQuotaRetry(pipeline, buffer)
        if (!destroyed && gen === seekGen) {
          file.releaseUsedSamples(id, nextSample)
        }
      })
      if (last) {
        pipeline.ended = true
        tryEndOfStream()
      }
    }

    // Phase 1: parse moov atom (supports both faststart and moov-at-end)
    let probeOffset = 0
    let probedBytes = 0
    while (!destroyed && !moovReady) {
      if (probeOffset >= prefetcher.totalSize) {
        failFallback(new Error("Reached EOF before finding MP4 moov atom"))
        return
      }
      if (probedBytes >= MAX_MOOV_PROBE_BYTES) {
        failFallback(new Error("MP4 moov probe budget exceeded"))
        return
      }

      let bytes: Uint8Array | null
      try {
        bytes = await readWithRetry(probeOffset, sessionAbort.signal)
      } catch (err) {
        failStream(err)
        return
      }
      if (destroyed || !bytes) return
      if (bytes.byteLength === 0) break

      // Make sure a moov that starts in this slice is complete, then hide its udta
      // boxes from MP4Box (see neutralizeMoovUserData).
      const moovEnd = findIncompleteMoovEnd(bytes)
      if (moovEnd > 0 && moovEnd <= MAX_MOOV_PROBE_BYTES) {
        const parts: Uint8Array[] = [bytes]
        let have = bytes.byteLength
        while (have < moovEnd) {
          let more: Uint8Array | null
          try {
            more = await readWithRetry(probeOffset + have, sessionAbort.signal)
          } catch (err) {
            failStream(err)
            return
          }
          if (destroyed || !more) return
          if (more.byteLength === 0) break
          parts.push(more)
          have += more.byteLength
        }
        bytes = concatBytes(parts, have)
      } else {
        bytes = bytes.slice()
      }
      neutralizeMoovUserData(bytes)

      probedBytes += bytes.byteLength
      const mp4buf = MP4BoxBuffer.fromArrayBuffer(
        toArrayBuffer(bytes),
        probeOffset,
      )
      const isLast = probeOffset + bytes.byteLength >= prefetcher.totalSize
      const nextOffset = file.appendBuffer(mp4buf, isLast)

      if (moovReady) {
        break
      }

      if (
        typeof nextOffset === "number" &&
        Number.isFinite(nextOffset) &&
        nextOffset >= 0 &&
        nextOffset < prefetcher.totalSize
      ) {
        if (
          Math.abs(nextOffset - (probeOffset + bytes.byteLength)) >
          FEED_SLICE_BYTES * 2
        ) {
          prefetcher.seek(nextOffset)
        }
        probeOffset = nextOffset
      } else {
        probeOffset += bytes.byteLength
      }
    }

    if (!moovReady && !destroyed) {
      failFallback(new Error("MP4 metadata could not be initialized"))
      return
    }

    // Phase 2: stream media segments within sliding ahead buffer window
    while (!destroyed) {
      if (
        video.currentTime > BACK_BUFFER_EVICT_TRIGGER_SEC &&
        video.currentTime - lastEvictTime > 15
      ) {
        lastEvictTime = video.currentTime
        const removeEnd = Math.max(0, video.currentTime - BACK_BUFFER_KEEP_SEC)
        const gen = seekGen
        for (const pipeline of trackPipelines.values()) {
          enqueueTrackOp(pipeline, gen, async () => {
            if (pipeline.sourceBuffer.buffered.length > 0 && removeEnd > 0) {
              pipeline.sourceBuffer.remove(0, removeEnd)
              await waitForUpdateEnd(pipeline.sourceBuffer)
            }
          })
        }
      }

      if (EOFReached || getBufferedAheadSec(video) >= aheadHighSec) {
        await waitForWake(sessionAbort.signal)
        continue
      }

      if (feedOffset >= prefetcher.totalSize) {
        EOFReached = true
        file.flush()
        tryEndOfStream()
        continue
      }

      const myGen = seekGen
      const readOffset = feedOffset
      let bytes: Uint8Array | null
      try {
        bytes = await readWithRetry(readOffset, seekAbort.signal)
      } catch (err) {
        if (destroyed) return
        if (myGen !== seekGen) continue
        failStream(err)
        return
      }

      if (destroyed) return
      if (myGen !== seekGen || !bytes) continue
      if (bytes.byteLength === 0) {
        EOFReached = true
        file.flush()
        tryEndOfStream()
        continue
      }

      const mp4buf = MP4BoxBuffer.fromArrayBuffer(
        toArrayBuffer(bytes),
        readOffset,
      )
      const isLast = readOffset + bytes.byteLength >= prefetcher.totalSize
      file.appendBuffer(mp4buf, isLast)

      if (myGen === seekGen) {
        feedOffset = readOffset + bytes.byteLength
      }
    }
  }

  void run().catch((err) => {
    if (destroyed) return
    console.warn(
      "Transfer.it MP4-MSE failed, falling back to native playback:",
      err,
    )
    failFallback(err)
  })

  return {
    destroy: cleanup,
  }
}

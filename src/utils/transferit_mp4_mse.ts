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
const BACK_BUFFER_EVICT_TRIGGER_SEC = 45
const BACK_BUFFER_KEEP_SEC = 30

export interface TransferItMp4MseOptions {
  video: HTMLMediaElement
  offload: ClientOffload
  initialTime?: number
  onUnsupportedCodec: (reason: string) => void
  onFallbackNative: (err: unknown) => void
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

    try {
      await doAppend()
    } catch (err) {
      if (err instanceof DOMException && err.name === "QuotaExceededError") {
        const removeEnd = Math.max(0, video.currentTime - 10)
        if (removeEnd > 0 && sb.buffered.length > 0) {
          await waitForUpdateEnd(sb)
          if (destroyed || !mediaSource || mediaSource.readyState !== "open") {
            return
          }
          sb.remove(0, removeEnd)
          await waitForUpdateEnd(sb)
          await doAppend()
          return
        }
      }
      throw err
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
    if (getBufferedAheadSec(video) < AHEAD_BUFFER_LOW_SEC) {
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

  const run = async () => {
    const { createFile, MP4BoxBuffer } = await import("mp4box")
    if (destroyed) return

    prefetcher = new TransferItMultiRangePrefetcher(offload, {
      chunkSize: FEED_SLICE_BYTES,
      concurrency: 4,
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
        mediaSource.duration = info.duration / info.timescale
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

      const bytes = await prefetcher.readBytes(
        probeOffset,
        FEED_SLICE_BYTES,
        sessionAbort.signal,
      )
      if (destroyed) return
      if (bytes.byteLength === 0) break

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

      if (EOFReached || getBufferedAheadSec(video) >= AHEAD_BUFFER_HIGH_SEC) {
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
      let bytes: Uint8Array
      try {
        bytes = await prefetcher.readBytes(
          readOffset,
          FEED_SLICE_BYTES,
          seekAbort.signal,
        )
      } catch (err) {
        if (destroyed) return
        if (myGen !== seekGen) continue
        throw err
      }

      if (destroyed) return
      if (myGen !== seekGen) continue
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

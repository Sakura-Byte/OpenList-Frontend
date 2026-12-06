import type { ClientOffload } from "~/types"
import { useCDN } from "~/hooks/useCDN"
import {
  canMultiThreadTransferIt,
  isTransferItMultiThreadEnabled,
  TransferItMultiRangePrefetcher,
} from "./transferit_range_loader"

const IO_EOF = -1048576 // IOError.END = -(1 << 20)
const IO_FLAG_SEEKABLE = 1 // IOFlags.SEEKABLE

// 29-byte minimal WASM SIMD validation probe (avoids loading -simd on unsupported engines)
const WASM_SIMD_PROBE = Uint8Array.from(
  atob("AGFzbQEAAAABBQFgAAF7AhIBA2VudgZtZW1vcnkCAwGAgAIDAgEACgoBCABBAP0ABAAL"),
  (c) => c.charCodeAt(0),
)

const DECODE_CODEC_MAP: Record<number, string> = {
  2: "mpeg2video",
  7: "mjpeg",
  12: "mpeg4",
  17: "wmv",
  18: "wmv",
  27: "h264",
  30: "theora",
  71: "wmv",
  139: "vp8",
  167: "vp9",
  173: "hevc",
  225: "av1",
  86017: "mp3",
  86018: "aac",
  86019: "ac3",
  86020: "dca",
  86021: "vorbis",
  86023: "wma",
  86024: "wma",
  86028: "flac",
  86052: "wma",
  86053: "wma",
  86054: "wma",
  86056: "eac3",
  86076: "opus",
}

interface AVPlayerCustomIOLoaderBase {
  ext: string
  flags: number
  open(): Promise<number>
  read(buffer: Uint8Array): Promise<number>
  seek(pos: bigint | number): Promise<number>
  size(): Promise<bigint>
  stop?(): Promise<void>
}

interface AVPlayerInstance {
  currentTime: bigint
  on(event: string, listener: (...args: unknown[]) => void): void
  off(event: string, listener?: (...args: unknown[]) => void): void
  load(
    source: string | File | AVPlayerCustomIOLoaderBase,
    options?: {
      ext?: string
      externalSubtitles?: CompatSubtitle[]
      isLive?: boolean
    },
  ): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(timestampMs: bigint): Promise<void>
  stop(noEvent?: boolean): Promise<void>
  destroy(): Promise<void>
}

interface AVPlayerConstructor {
  new (options: {
    container: HTMLElement
    wasmBaseUrl?: string
    getWasm?: (
      type: "decoder" | "resampler" | "stretchpitcher" | "scaler",
      codecId?: number,
    ) => string
    checkUseMSE?: (streams: unknown[]) => boolean
    enableHardware?: boolean
    enableWebCodecs?: boolean
    enableWorker?: boolean
    preLoadTime?: number
    ui?: {
      hasFolder?: boolean
      folderFolded?: boolean
      hasHeader?: boolean
      hasFooter?: boolean
    }
  }): AVPlayerInstance
  IOLoader: {
    CustomIOLoader: { new (): AVPlayerCustomIOLoaderBase }
  }
}

declare global {
  interface Window {
    AVPlayer?: AVPlayerConstructor
  }
}

export interface CompatSubtitle {
  source: string
  title?: string
  lang?: string
}

export interface MountCompatAVPlayerOptions {
  container: HTMLDivElement
  rawUrl: string
  fileName: string
  fileExt: string
  offload?: ClientOffload
  externalSubtitles?: CompatSubtitle[]
  startTimeSec?: number
  autoplay?: boolean
  disableMSE?: boolean
  onEnded?: () => void
  onError?: (err: unknown) => void
}

export interface CompatAVPlayerHandle {
  getCurrentTimeSec: () => number
  destroy: () => Promise<void>
}

let cachedSimdSupport: boolean | undefined
function supportsWasmSimd(): boolean {
  if (cachedSimdSupport === undefined) {
    cachedSimdSupport =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(WASM_SIMD_PROBE)
  }
  return cachedSimdSupport
}

function resolveLibmediaWasmUrl(
  absBase: string,
  type: "decoder" | "resampler" | "stretchpitcher" | "scaler",
  codecId?: number,
): string {
  const suffix = supportsWasmSimd() ? "-simd" : ""
  if (type === "resampler") {
    return `${absBase}/resample/resample${suffix}.wasm`
  }
  if (type === "scaler") {
    return `${absBase}/scale/scale${suffix}.wasm`
  }
  if (type === "stretchpitcher") {
    return `${absBase}/stretchpitch/stretchpitch${suffix}.wasm`
  }
  if (type === "decoder" && typeof codecId === "number") {
    if (codecId > 65536 && codecId <= 65572) {
      return `${absBase}/decode/pcm${suffix}.wasm`
    }
    if (codecId >= 69632 && codecId <= 69683) {
      return `${absBase}/decode/adpcm${suffix}.wasm`
    }
    const name = DECODE_CODEC_MAP[codecId]
    if (name) {
      return `${absBase}/decode/${name}${suffix}.wasm`
    }
  }
  return null as unknown as string
}

let avPlayerLoadPromise: Promise<AVPlayerConstructor> | null = null

export function ensureAVPlayerLoaded(): Promise<AVPlayerConstructor> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("AVPlayer requires a browser environment"))
  }
  if (window.AVPlayer) {
    return Promise.resolve(window.AVPlayer)
  }
  if (!avPlayerLoadPromise) {
    const { libMediaPath } = useCDN()
    const absBase = new URL(libMediaPath(), window.location.href)
      .toString()
      .replace(/\/+$/, "")
    const scriptUrl = `${absBase}/avplayer.js`

    avPlayerLoadPromise = new Promise<AVPlayerConstructor>(
      (resolve, reject) => {
        const existing = document.getElementById(
          "openlist-avplayer-ui",
        ) as HTMLScriptElement | null
        if (existing && window.AVPlayer) {
          resolve(window.AVPlayer)
          return
        }
        existing?.remove()

        const script = document.createElement("script")
        script.id = "openlist-avplayer-ui"
        script.type = "text/javascript"
        script.src = scriptUrl
        script.onload = () => {
          if (window.AVPlayer) {
            resolve(window.AVPlayer)
          } else {
            avPlayerLoadPromise = null
            reject(
              new Error(`AVPlayer global missing after loading ${scriptUrl}`),
            )
          }
        }
        script.onerror = () => {
          script.remove()
          avPlayerLoadPromise = null
          reject(new Error(`Failed to load AVPlayer script: ${scriptUrl}`))
        }
        document.head.appendChild(script)
      },
    )
  }
  return avPlayerLoadPromise
}

function createTransferItIOLoader(
  AVPlayerCtor: AVPlayerConstructor,
  prefetcher: TransferItMultiRangePrefetcher,
  fileExt: string,
  displayName: string,
): AVPlayerCustomIOLoaderBase {
  const BaseLoader = AVPlayerCtor.IOLoader.CustomIOLoader
  class TransferItIOLoader extends BaseLoader {
    readonly name = displayName
    private pos = 0

    get ext(): string {
      return fileExt
    }

    get flags(): number {
      return IO_FLAG_SEEKABLE
    }

    async open(): Promise<number> {
      this.pos = 0
      return 0
    }

    async read(buffer: Uint8Array): Promise<number> {
      if (this.pos >= prefetcher.totalSize) {
        return IO_EOF
      }
      const n = await prefetcher.readInto(this.pos, buffer)
      if (n <= 0) {
        return IO_EOF
      }
      this.pos += n
      return n
    }

    async seek(pos: bigint | number): Promise<number> {
      const nextPos = Math.max(0, Math.min(prefetcher.totalSize, Number(pos)))
      this.pos = nextPos
      prefetcher.seek(nextPos)
      return 0
    }

    async size(): Promise<bigint> {
      return BigInt(prefetcher.totalSize)
    }

    async stop(): Promise<void> {
      prefetcher.destroy()
    }
  }

  return new TransferItIOLoader()
}

export async function mountCompatAVPlayer(
  options: MountCompatAVPlayerOptions,
): Promise<CompatAVPlayerHandle> {
  const AVPlayerCtor = await ensureAVPlayerLoaded()
  const { libMediaPath } = useCDN()
  const absBase = new URL(libMediaPath(), window.location.href)
    .toString()
    .replace(/\/+$/, "")

  options.container.replaceChildren()

  const normalizedExt = options.fileExt.replace(/^\./, "").toLowerCase()
  let prefetcher: TransferItMultiRangePrefetcher | null = null

  const player = new AVPlayerCtor({
    container: options.container,
    wasmBaseUrl: absBase,
    getWasm: (type, codecId) => resolveLibmediaWasmUrl(absBase, type, codecId),
    checkUseMSE: options.disableMSE ? () => false : undefined,
    enableHardware: true,
    enableWebCodecs: true,
    enableWorker: true,
    preLoadTime: 10,
    ui: {
      hasFolder: false,
      hasHeader: false,
      hasFooter: true,
    },
  })

  if (options.onEnded) {
    player.on("ended", () => options.onEnded?.())
  }
  if (options.onError) {
    player.on("error", (err) => options.onError?.(err))
  }

  // Strictly restrict multi-threaded Range prefetching to Transfer.it
  let source: string | AVPlayerCustomIOLoaderBase = options.rawUrl
  if (canMultiThreadTransferIt(options.offload)) {
    const useMulti = isTransferItMultiThreadEnabled()
    prefetcher = new TransferItMultiRangePrefetcher(
      options.offload,
      useMulti
        ? { concurrency: 4, aheadChunks: 12 }
        : { concurrency: 1, aheadChunks: 1 },
    )
    source = createTransferItIOLoader(
      AVPlayerCtor,
      prefetcher,
      normalizedExt,
      options.offload.filename || options.fileName,
    )
  }

  try {
    await player.load(source, {
      ext: normalizedExt,
      externalSubtitles: options.externalSubtitles?.length
        ? options.externalSubtitles
        : undefined,
    })

    if (options.autoplay !== false) {
      await player.play().catch(() => {})
    }
    if (options.startTimeSec && options.startTimeSec > 0.5) {
      await player
        .seek(BigInt(Math.round(options.startTimeSec * 1000)))
        .catch(() => {})
    }
  } catch (err) {
    prefetcher?.destroy()
    await player.destroy().catch(() => {})
    options.container.replaceChildren()
    throw err
  }

  let destroyed = false
  return {
    getCurrentTimeSec() {
      if (destroyed) return 0
      return Number(player.currentTime || 0n) / 1000
    },
    async destroy() {
      if (destroyed) return
      destroyed = true
      prefetcher?.destroy()
      prefetcher = null
      try {
        await player.destroy()
      } catch {
        // Ignore teardown errors
      }
      options.container.replaceChildren()
    },
  }
}

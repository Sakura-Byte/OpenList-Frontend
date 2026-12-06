import fs from "node:fs"
import path from "node:path"

if (process.env.VITE_LITE === "true") {
  console.log("[fetch_libmedia_wasm] Skipping WASM download in VITE_LITE mode.")
  process.exit(0)
}

const BASE_URL =
  "https://raw.githubusercontent.com/zhaohappy/libmedia/v1.4.0/dist"
const CACHE_ROOT = path.resolve(process.cwd(), ".cache/libmedia-wasm")

const DECODE_CODECS = [
  "av1",
  "hevc",
  "h264",
  "vp9",
  "vp8",
  "mpeg4",
  "mpeg2video",
  "wmv",
  "theora",
  "mjpeg",
  "aac",
  "ac3",
  "eac3",
  "dca",
  "flac",
  "opus",
  "vorbis",
  "mp3",
  "pcm",
  "adpcm",
  "wma",
]

const FILES = [
  ...DECODE_CODECS.flatMap((codec) => [
    `decode/${codec}.wasm`,
    `decode/${codec}-simd.wasm`,
  ]),
  "resample/resample.wasm",
  "resample/resample-simd.wasm",
  "stretchpitch/stretchpitch.wasm",
  "stretchpitch/stretchpitch-simd.wasm",
  "scale/scale.wasm",
  "scale/scale-simd.wasm",
]

async function downloadFile(relPath) {
  const destPath = path.join(CACHE_ROOT, relPath)
  try {
    const stat = fs.statSync(destPath)
    if (stat.isFile() && stat.size > 1024) {
      return false
    }
  } catch {
    // Not cached yet
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const url = `${BASE_URL}/${relPath}`
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`

  let lastErr
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      })
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`)
      }
      const data = new Uint8Array(await resp.arrayBuffer())
      if (data.byteLength <= 1024) {
        throw new Error(
          `Downloaded file too small (${data.byteLength} B): ${url}`,
        )
      }
      fs.writeFileSync(tmpPath, data)
      fs.renameSync(tmpPath, destPath)
      return true
    } catch (err) {
      lastErr = err
      try {
        fs.rmSync(tmpPath, { force: true })
      } catch {
        // Ignore cleanup errors
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 500))
      }
    }
  }
  throw lastErr
}

async function main() {
  const concurrency = 6
  let cursor = 0
  let downloaded = 0

  async function worker() {
    while (true) {
      const idx = cursor++
      if (idx >= FILES.length) return
      const didDownload = await downloadFile(FILES[idx])
      if (didDownload) downloaded++
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  console.log(
    `[fetch_libmedia_wasm] Verified ${FILES.length} WASM files (${downloaded} downloaded) in ${CACHE_ROOT}`,
  )
}

main().catch((err) => {
  console.error("[fetch_libmedia_wasm] Failed:", err)
  process.exit(1)
})

import { Box } from "@hope-ui/solid"
import { VideoBox } from "./video_box"
import { createEffect, createSignal, on, onCleanup, onMount } from "solid-js"
import { getSettingBool, objStore } from "~/store"
import {
  clearMediaElementSources,
  createTransferItRetryLimiter,
  guessTransferItMimeType,
  mintTransferItDirectUrl,
  restoreMediaPositionAndPlay,
  setMediaElementSource,
  shouldBypassTransferItMediaOffload,
} from "~/utils"
import View360, { ControlBar, EquirectProjection } from "@egjs/view360"
import "@egjs/view360/css/view360.min.css"
import "./video360.css"

const Preview = () => {
  let viewer: View360
  let videoRef!: HTMLVideoElement
  let loadSeq = 0
  const retryLimiter = createTransferItRetryLimiter(2, 15_000)

  onMount(() => {
    const container = document.getElementById("view360-container")

    if (container && videoRef) {
      viewer = new View360(container, {
        projection: new EquirectProjection({
          src: videoRef,
          video: {
            autoplay: getSettingBool("video_autoplay"),
          },
        }),
        plugins: [
          new ControlBar({
            pieView: { order: 0 },
            gyroButton: { position: "top-right", order: 1 },
            vrButton: { position: "top-right", order: 2 },
          }),
        ],
      })
    }
  })

  createEffect(
    on(
      () => [objStore.raw_url, objStore.client_offload] as const,
      ([rawUrl, offload]) => {
        if (!videoRef) return
        const seq = ++loadSeq
        retryLimiter.reset()
        let cancelled = false
        let recovering = false
        let cancelRestore: (() => void) | undefined

        const fallbackToRaw = (savedTime = 0, shouldResume = false) => {
          if (cancelled || seq !== loadSeq) return
          cancelRestore?.()
          clearMediaElementSources(videoRef)
          if (savedTime > 0 || shouldResume) {
            cancelRestore = restoreMediaPositionAndPlay(
              videoRef,
              savedTime,
              shouldResume,
            )
          }
          videoRef.src = rawUrl
          videoRef.load()
        }

        if (
          offload?.provider === "transferit" &&
          !shouldBypassTransferItMediaOffload()
        ) {
          const mime = guessTransferItMimeType(
            offload.filename || objStore.obj.name,
            "video/mp4",
          )
          const onError = () => {
            if (cancelled || recovering || seq !== loadSeq) return
            recovering = true
            const savedTime = videoRef.currentTime || 0
            const shouldResume =
              !videoRef.paused || getSettingBool("video_autoplay")
            if (!retryLimiter.canRetry()) {
              fallbackToRaw(savedTime, shouldResume)
              return
            }
            mintTransferItDirectUrl(offload, true)
              .then((freshUrl) => {
                if (cancelled || seq !== loadSeq) return
                recovering = false
                cancelRestore?.()
                cancelRestore = restoreMediaPositionAndPlay(
                  videoRef,
                  savedTime,
                  shouldResume,
                )
                setMediaElementSource(videoRef, freshUrl, mime, onError)
              })
              .catch(() => {
                recovering = false
                fallbackToRaw(savedTime, shouldResume)
              })
          }

          videoRef.addEventListener("error", onError)
          onCleanup(() => {
            cancelled = true
            cancelRestore?.()
            videoRef.removeEventListener("error", onError)
          })

          mintTransferItDirectUrl(offload, true)
            .then((directUrl) => {
              if (cancelled || seq !== loadSeq) return
              if (getSettingBool("video_autoplay")) {
                cancelRestore = restoreMediaPositionAndPlay(videoRef, 0, true)
              }
              setMediaElementSource(videoRef, directUrl, mime, onError)
            })
            .catch(() => {
              fallbackToRaw(0, getSettingBool("video_autoplay"))
            })
        } else {
          onCleanup(() => {
            cancelled = true
            cancelRestore?.()
          })
          fallbackToRaw(0, false)
        }
      },
    ),
  )

  onCleanup(() => {
    loadSeq++
    if (videoRef) {
      clearMediaElementSources(videoRef)
    }
    viewer?.destroy()
  })

  const [autoNext, setAutoNext] = createSignal(false)

  return (
    <VideoBox onAutoNextChange={setAutoNext}>
      <Box w="$full" h="60vh" id="video360-player">
        <Box
          w={"100%"}
          h={"100%"}
          id="view360-container"
          className="view360-container"
        >
          <canvas class="view360-canvas" />
          <video
            ref={videoRef}
            id="view360-video"
            playsinline
            crossOrigin="anonymous"
            style="display: none;"
          />
        </Box>
      </Box>
    </VideoBox>
  )
}

export default Preview

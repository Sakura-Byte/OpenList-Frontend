import { Box } from "@hope-ui/solid"
import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js"
import { useRouter, useLink, useT } from "~/hooks"
import {
  getMainColor,
  getSettingBool,
  objStore,
  setShouldKeepState,
} from "~/store"
import { ClientOffload, Obj, ObjType } from "~/types"
import {
  canUseTransferItMp4Mse,
  clearMediaElementSources,
  CompatAVPlayerHandle,
  composeTimeoutSignal,
  createTransferItRetryLimiter,
  ext,
  guessTransferItMimeType,
  isTransferItMultiThreadEnabled,
  mintTransferItDirectUrl,
  mountCompatAVPlayer,
  notify,
  refreshTransferItDirectUrl,
  pathDir,
  pathJoin,
  restoreMediaPositionAndPlay,
  setMediaElementSource,
  setTransferItMultiThreadEnabled,
  shouldBypassTransferItMediaOffload,
  startTransferItMp4Mse,
  TransferItMp4MseHandle,
} from "~/utils"
import Artplayer, { type Events, type Option, type Setting } from "artplayer"
import { type Option as DanmukuOption } from "artplayer-plugin-danmuku"
import type mpegts from "mpegts.js"
import type Hls from "hls.js"
import { currentLang } from "~/app/i18n"
import { AutoHeightPlugin, VideoBox, type VideoEngineMode } from "./video_box"
import { ArtPlayerIconsSubtitle } from "~/components/icons"
import { useNavigate } from "@solidjs/router"
import "./artplayer.css"

const STREAM_CUSTOM_EXTS = new Set(["flv", "m2ts", "m3u8"])
const COMPAT_DEFAULT_EXTS = new Set([
  "mkv",
  "avi",
  "wmv",
  "asf",
  "rm",
  "rmvb",
  "ts",
  "tp",
  "vob",
  "divx",
  "3gp",
])
const ENGINE_MODE_SESSION_KEY = "video_engine_mode"

function readInitialEngineMode(): VideoEngineMode {
  if (typeof sessionStorage === "undefined") return "auto"
  const raw = sessionStorage.getItem(ENGINE_MODE_SESSION_KEY)
  if (raw === "artplayer" || raw === "compat") return raw
  return "auto"
}

const Preview = () => {
  const { pathname, searchParams } = useRouter()
  const { proxyLink } = useLink()
  const navigate = useNavigate()
  const t = useT()

  const [autoNext, setAutoNext] = createSignal<boolean>()
  const [engineMode, setEngineMode] = createSignal<VideoEngineMode>(
    readInitialEngineMode(),
  )
  const [activeEngine, setActiveEngine] = createSignal<"artplayer" | "compat">(
    "artplayer",
  )

  const videos = createMemo(() =>
    objStore.objs.filter((obj) => obj.type === ObjType.VIDEO),
  )

  let player: Artplayer
  let flvPlayer: mpegts.Player | undefined
  let hlsPlayer: Hls | undefined
  let compatContainerRef: HTMLDivElement | undefined
  let compatHandle: CompatAVPlayerHandle | null = null
  let activeMse: TransferItMp4MseHandle | null = null
  let cleanedUp = false
  let nonTransferItCompatTried = false

  const next_video = () => {
    const index = videos().findIndex((f) => f.name === objStore.obj.name)
    if (index < videos().length - 1) {
      navigate(
        pathJoin(pathDir(location.pathname), videos()[index + 1].name) +
          "?auto_fullscreen=" +
          Boolean(player?.fullscreen),
      )
    }
  }

  const previous_video = () => {
    const index = videos().findIndex((f) => f.name === objStore.obj.name)
    if (index > 0) {
      navigate(
        pathJoin(pathDir(location.pathname), videos()[index - 1].name) +
          "?auto_fullscreen=" +
          Boolean(player?.fullscreen),
      )
    }
  }

  const transferItRetry = createTransferItRetryLimiter(2, 15_000)
  let switchSeq = 0
  let activeTransferIt: {
    offload: ClientOffload
    fallbackUrl: string
    mime: string
    currentUrl: string
    mintedAt: number
    recovering: boolean
    compatTried: boolean
    seq: number
    cancelMetadataRestore?: () => void
  } | null = null

  let cancelFallbackRestore: (() => void) | undefined

  const stopArtPlayerMedia = () => {
    activeMse?.destroy()
    activeMse = null
    activeTransferIt?.cancelMetadataRestore?.()
    activeTransferIt = null
    cancelFallbackRestore?.()
    cancelFallbackRestore = undefined
    flvPlayer?.destroy()
    flvPlayer = undefined
    hlsPlayer?.destroy()
    hlsPlayer = undefined
    if (player) {
      player.pause()
      clearMediaElementSources(player.video)
      player.video.removeAttribute("src")
    }
  }

  const subtitleAndDanmu = createMemo(() => {
    const subtitle: Obj[] = []
    let danmu: Obj | undefined
    for (const obj of objStore.related) {
      const name = obj.name.toLowerCase()
      if (
        name.endsWith(".srt") ||
        name.endsWith(".ass") ||
        name.endsWith(".vtt")
      ) {
        subtitle.push(obj)
      } else if (!danmu && name.endsWith(".xml")) {
        danmu = obj
      }
    }
    return { subtitle, danmu }
  })

  const switchToCompat = async (opts: {
    url: string
    fileExt: string
    offload?: ClientOffload
    savedTime?: number
    shouldResume?: boolean
    disableMSE?: boolean
    autoSwitchedNotice?: boolean
    seqOverride?: number
  }) => {
    const seq = opts.seqOverride ?? ++switchSeq
    stopArtPlayerMedia()
    if (player) {
      player.fullscreenWeb = false
      player.fullscreen = false
    }
    setActiveEngine("compat")

    if (opts.autoSwitchedNotice) {
      notify.info(t("home.preview.switched_to_compat"))
    }

    const prevHandle = compatHandle
    compatHandle = null
    if (prevHandle) {
      await prevHandle.destroy()
    }
    if (cleanedUp || seq !== switchSeq || !compatContainerRef) return

    const externalSubtitles = subtitleAndDanmu().subtitle.map((item) => ({
      source: proxyLink(item, true),
      title: item.name,
      lang: ext(item.name).toLowerCase(),
    }))

    try {
      const handle = await mountCompatAVPlayer({
        container: compatContainerRef,
        rawUrl: opts.url,
        fileName: objStore.obj.name,
        fileExt: opts.fileExt,
        offload: opts.offload,
        externalSubtitles,
        startTimeSec: opts.savedTime,
        autoplay: opts.shouldResume ?? getSettingBool("video_autoplay"),
        disableMSE: opts.disableMSE,
        onEnded: () => {
          if (!autoNext()) return
          next_video()
        },
        onError: (err) => {
          console.warn("Compat AVPlayer playback error:", err)
        },
      })
      if (cleanedUp || seq !== switchSeq) {
        await handle.destroy()
        return
      }
      compatHandle = handle
    } catch (err) {
      console.warn("Failed to initialize compat AVPlayer:", err)
    }
  }

  const isLikelyErrorContentType = (contentType: string | null): boolean => {
    if (!contentType) return false
    const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
    return (
      mime === "text/html" ||
      mime === "application/json" ||
      mime === "text/plain" ||
      mime === "application/xml" ||
      mime === "text/xml"
    )
  }

  const probeMediaUrlPlayable = async (
    mediaUrl: string,
  ): Promise<{ playable: boolean; status?: number }> => {
    if (!mediaUrl) return { playable: false }
    const { signal, cleanup } = composeTimeoutSignal(undefined, 4_000)
    try {
      const resp = await fetch(mediaUrl, {
        headers: { Range: "bytes=0-1" },
        signal,
      })
      const playable =
        (resp.status === 206 || resp.status === 200) &&
        !isLikelyErrorContentType(resp.headers.get("content-type"))
      try {
        await resp.body?.cancel()
      } catch {
        // Ignore body cancel failures
      }
      return { playable, status: resp.status }
    } catch {
      return { playable: false }
    } finally {
      cleanup()
    }
  }

  const fallbackVideoToRaw = (
    fallbackUrl: string,
    savedTime: number,
    shouldResume: boolean,
  ) => {
    activeTransferIt?.cancelMetadataRestore?.()
    activeTransferIt = null
    cancelFallbackRestore?.()
    cancelFallbackRestore = undefined
    clearMediaElementSources(player.video)
    player.option.type = ext(objStore.obj.name)
    if (savedTime > 0 || shouldResume) {
      cancelFallbackRestore = restoreMediaPositionAndPlay(
        player.video,
        savedTime,
        shouldResume,
        () => player.play(),
      )
    }
    player.switchUrl(fallbackUrl).catch(() => {})
  }

  const handleTransferItError = () => {
    const state = activeTransferIt
    if (!state || state.recovering || state.seq !== switchSeq) return
    state.recovering = true

    const savedTime = player.video.currentTime || 0
    const shouldResume = !player.video.paused || player.playing
    const mediaErrCode = player.video.error?.code
    const fileExt = ext(objStore.obj.name).toLowerCase()

    const tryAutoCompatOrRenew = async () => {
      if (
        engineMode() === "auto" &&
        !state.compatTried &&
        !STREAM_CUSTOM_EXTS.has(fileExt)
      ) {
        if (mediaErrCode === MediaError.MEDIA_ERR_DECODE) {
          state.compatTried = true
          await switchToCompat({
            url: state.fallbackUrl,
            fileExt,
            offload: state.offload,
            savedTime,
            shouldResume,
            disableMSE: true,
            autoSwitchedNotice: true,
          })
          return
        }

        if (state.currentUrl && Date.now() - state.mintedAt < 20_000) {
          const probe = await probeMediaUrlPlayable(state.currentUrl)
          if (
            cleanedUp ||
            activeTransferIt !== state ||
            state.seq !== switchSeq
          )
            return
          if (probe.playable) {
            state.compatTried = true
            await switchToCompat({
              url: state.fallbackUrl,
              fileExt,
              offload: state.offload,
              savedTime,
              shouldResume,
              disableMSE: true,
              autoSwitchedNotice: true,
            })
            return
          }
        }
      }

      if (!transferItRetry.canRetry()) {
        console.warn(
          "Transfer.it video retry limit reached, falling back to proxy URL",
        )
        fallbackVideoToRaw(state.fallbackUrl, savedTime, shouldResume)
        return
      }

      try {
        const freshUrl = await refreshTransferItDirectUrl(
          state.offload,
          state.currentUrl || undefined,
        )
        if (cleanedUp || activeTransferIt !== state || state.seq !== switchSeq)
          return
        state.recovering = false
        state.currentUrl = freshUrl
        state.mintedAt = Date.now()
        player.option.url = freshUrl
        state.cancelMetadataRestore?.()
        state.cancelMetadataRestore = restoreMediaPositionAndPlay(
          player.video,
          savedTime,
          shouldResume,
          () => player.play(),
        )
        setMediaElementSource(
          player.video,
          freshUrl,
          state.mime,
          handleTransferItError,
        )
      } catch (err) {
        console.warn(
          "Transfer.it video recovery mint failed, falling back to proxy URL:",
          err,
        )
        if (cleanedUp || activeTransferIt !== state || state.seq !== switchSeq)
          return
        fallbackVideoToRaw(state.fallbackUrl, savedTime, shouldResume)
      }
    }

    void tryAutoCompatOrRenew()
  }

  let option: Option = {
    container: "#video-player",
    volume: 1.0,
    autoplay: getSettingBool("video_autoplay"),
    autoSize: false,
    autoMini: true,
    loop: false,
    flip: true,
    playbackRate: true,
    aspectRatio: true,
    screenshot: true,
    setting: true,
    hotkey: true,
    pip: true,
    mutex: true,
    fullscreen: true,
    fullscreenWeb: true,
    subtitleOffset: true,
    miniProgressBar: false,
    playsInline: true,
    theme: getMainColor(),
    controls: [
      {
        name: "previous-button",
        index: 10,
        position: "left",
        html: '<svg fill="none" stroke-width="2" xmlns="http://www.w3.org/2000/svg" height="22" width="22" class="icon icon-tabler icon-tabler-player-track-prev-filled" width="1em" height="1em" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" style="overflow: visible; color: currentcolor;"><path stroke="none" d="M0 0h24v24H0z" fill="none"></path><path d="M20.341 4.247l-8 7a1 1 0 0 0 0 1.506l8 7c.647 .565 1.659 .106 1.659 -.753v-14c0 -.86 -1.012 -1.318 -1.659 -.753z" stroke-width="0" fill="currentColor"></path><path d="M9.341 4.247l-8 7a1 1 0 0 0 0 1.506l8 7c.647 .565 1.659 .106 1.659 -.753v-14c0 -.86 -1.012 -1.318 -1.659 -.753z" stroke-width="0" fill="currentColor"></path></svg>',
        tooltip: "Previous",
        click: function () {
          previous_video()
        },
      },
      {
        name: "next-button",
        index: 11,
        position: "left",
        html: '<svg fill="none" stroke-width="2" xmlns="http://www.w3.org/2000/svg" height="22" width="22" class="icon icon-tabler icon-tabler-player-track-next-filled" width="1em" height="1em" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" style="overflow: visible; color: currentcolor;"><path stroke="none" d="M0 0h24v24H0z" fill="none"></path><path d="M2 5v14c0 .86 1.012 1.318 1.659 .753l8 -7a1 1 0 0 0 0 -1.506l-8 -7c-.647 -.565 -1.659 -.106 -1.659 .753z" stroke-width="0" fill="currentColor"></path><path d="M13 5v14c0 .86 1.012 1.318 1.659 .753l8 -7a1 1 0 0 0 0 -1.506l-8 -7c-.647 -.565 -1.659 -.106 -1.659 .753z" stroke-width="0" fill="currentColor"></path></svg>',
        tooltip: "Next",
        click: function () {
          next_video()
        },
      },
    ],
    quality: [],
    plugins: [AutoHeightPlugin],
    whitelist: [],
    settings: [],
    moreVideoAttr: {
      // @ts-ignore
      "webkit-playsinline": true,
      playsInline: true,
      crossOrigin: "anonymous",
    },
    customType: {
      flv: function (video: HTMLMediaElement, url: string) {
        const seq = switchSeq
        flvPlayer?.destroy()
        flvPlayer = undefined
        void import("mpegts.js").then(({ default: mpegtsMod }) => {
          if (cleanedUp || seq !== switchSeq) return
          const instance = mpegtsMod.createPlayer(
            {
              type: "flv",
              url: url,
            },
            { referrerPolicy: "same-origin" },
          )
          flvPlayer = instance
          instance.attachMediaElement(video)
          instance.load()
        })
      },
      m2ts: function (video: HTMLMediaElement, url: string) {
        const seq = switchSeq
        flvPlayer?.destroy()
        flvPlayer = undefined
        void import("mpegts.js").then(({ default: mpegtsMod }) => {
          if (cleanedUp || seq !== switchSeq) return
          const instance = mpegtsMod.createPlayer(
            {
              type: "m2ts",
              url: url,
            },
            { referrerPolicy: "same-origin" },
          )
          flvPlayer = instance
          instance.attachMediaElement(video)
          instance.load()
        })
      },
      m3u8: function (video: HTMLMediaElement, url: string) {
        const seq = switchSeq
        hlsPlayer?.destroy()
        hlsPlayer = undefined
        void import("hls.js").then(({ default: HlsMod }) => {
          if (cleanedUp || seq !== switchSeq) return
          const instance = new HlsMod()
          hlsPlayer = instance
          instance.loadSource(url)
          instance.attachMedia(video)
          if (!video.src) {
            video.src = url
          }
        })
      },
      transferit: function (video: HTMLMediaElement, url: string) {
        const state = activeTransferIt
        if (!state || state.seq !== switchSeq) return
        // Avoid redundant reload if Artplayer reconnect fires with an already-active URL
        if (
          state.currentUrl === url &&
          video.querySelector("source")?.getAttribute("src") === url &&
          state.recovering
        ) {
          return
        }
        state.currentUrl = url
        setMediaElementSource(video, url, state.mime, handleTransferItError)
      },
      transferit_mse: function (video: HTMLMediaElement, _url: string) {
        const state = activeTransferIt
        if (!state || state.seq !== switchSeq) return
        activeMse?.destroy()
        const seq = state.seq
        const savedTime = video.currentTime || 0
        const shouldResume = !video.paused || player.playing

        activeMse = startTransferItMp4Mse({
          video,
          offload: state.offload,
          initialTime: savedTime,
          onUnsupportedCodec: (reason) => {
            if (cleanedUp || seq !== switchSeq) return
            activeMse = null
            if (engineMode() === "auto") {
              void switchToCompat({
                url: state.fallbackUrl,
                fileExt: ext(objStore.obj.name).toLowerCase(),
                offload: state.offload,
                savedTime: player.video.currentTime || savedTime,
                shouldResume: true,
                disableMSE: true,
                autoSwitchedNotice: true,
              })
            } else {
              void activateNativeTransferIt(state, savedTime, shouldResume)
            }
          },
          onFallbackNative: () => {
            if (cleanedUp || seq !== switchSeq) return
            activeMse = null
            void activateNativeTransferIt(state, savedTime, shouldResume)
          },
          onStreamFailure: (err) => {
            if (cleanedUp || seq !== switchSeq) return
            activeMse = null
            // Direct gfs reads keep failing even after re-minting; the native player
            // would hit the same tickets (and on Safari degrades to serial 64 KiB
            // requests), so continue through the server proxy instead.
            console.warn(
              "Transfer.it multi-range stream failed, switching to proxy URL:",
              err,
            )
            fallbackVideoToRaw(
              state.fallbackUrl,
              player.video.currentTime || savedTime,
              !player.video.paused || player.playing || shouldResume,
            )
          },
        })
      },
    },
    lang: ["en", "zh-cn", "zh-tw"].includes(currentLang().toLowerCase())
      ? (currentLang().toLowerCase() as string)
      : "en",
    lock: true,
    fastForward: true,
    autoPlayback: true,
    autoOrientation: true,
    airplay: true,
  }

  const activateNativeTransferIt = async (
    state: NonNullable<typeof activeTransferIt>,
    savedTime: number,
    shouldResume: boolean,
  ) => {
    try {
      const directUrl = await mintTransferItDirectUrl(state.offload, false)
      if (cleanedUp || activeTransferIt !== state || state.seq !== switchSeq)
        return
      state.mintedAt = Date.now()
      player.option.type = "transferit"
      if (savedTime > 0 || shouldResume) {
        state.cancelMetadataRestore?.()
        state.cancelMetadataRestore = restoreMediaPositionAndPlay(
          player.video,
          savedTime,
          shouldResume,
          () => player.play(),
        )
      }
      await player.switchUrl(directUrl).catch(() => {})
    } catch (err) {
      console.warn(
        "Transfer.it video direct mint failed, falling back to proxy URL:",
        err,
      )
      if (cleanedUp || activeTransferIt !== state || state.seq !== switchSeq)
        return
      fallbackVideoToRaw(state.fallbackUrl, savedTime, shouldResume)
    }
  }

  // TODO: add a switch in manage panel to choose whether to enable `libass-wasm`
  const enableEnhanceAss = true

  const startPlaybackForUrl = (
    url: string,
    opts?: { savedTime?: number; shouldResume?: boolean },
  ) => {
    const seq = ++switchSeq
    nonTransferItCompatTried = false
    stopArtPlayerMedia()
    transferItRetry.reset()

    const savedTime = opts?.savedTime ?? 0
    const shouldResume =
      opts?.shouldResume ??
      (Boolean(player.playing) || getSettingBool("video_autoplay"))

    const offload = shouldBypassTransferItMediaOffload()
      ? undefined
      : objStore.client_offload
    const fileExt = ext(objStore.obj.name).toLowerCase()
    const mode = engineMode()

    if (
      mode === "compat" ||
      (mode === "auto" && COMPAT_DEFAULT_EXTS.has(fileExt))
    ) {
      void switchToCompat({
        url,
        fileExt,
        offload,
        savedTime,
        shouldResume,
        disableMSE: mode === "compat",
        seqOverride: seq,
      })
      return
    }

    if (compatHandle) {
      const oldHandle = compatHandle
      compatHandle = null
      void oldHandle.destroy()
    }
    setActiveEngine("artplayer")

    player.option.id = pathname()
    if (!player.video.crossOrigin) {
      player.video.crossOrigin = "anonymous"
    }

    if (
      offload?.provider === "transferit" &&
      !STREAM_CUSTOM_EXTS.has(fileExt)
    ) {
      player.setting.update({
        name: "setting_transferit_multithread",
        html: t("home.preview.transferit_multithread"),
        switch: isTransferItMultiThreadEnabled(),
        onSwitch: (item: Setting) => {
          const nextVal = !item.switch
          setTransferItMultiThreadEnabled(nextVal)
          const tNow = player.video.currentTime || 0
          const playingNow = !player.video.paused || player.playing
          startPlaybackForUrl(objStore.raw_url, {
            savedTime: tNow,
            shouldResume: playingNow,
          })
          return nextVal
        },
      })
    } else if (player.setting.find("setting_transferit_multithread")) {
      player.setting.remove("setting_transferit_multithread")
    }

    if (
      offload?.provider === "transferit" &&
      !STREAM_CUSTOM_EXTS.has(fileExt)
    ) {
      const mime = guessTransferItMimeType(
        offload.filename || objStore.obj.name,
        "video/mp4",
      )
      const state: NonNullable<typeof activeTransferIt> = {
        offload,
        fallbackUrl: url,
        mime,
        currentUrl: "",
        mintedAt: Date.now(),
        recovering: false,
        compatTried: false,
        seq,
      }
      activeTransferIt = state

      if (canUseTransferItMp4Mse(offload, fileExt)) {
        player.option.type = "transferit_mse"
        if (savedTime > 0 || shouldResume) {
          state.cancelMetadataRestore = restoreMediaPositionAndPlay(
            player.video,
            savedTime,
            shouldResume,
            () => player.play(),
          )
        }
        player.switchUrl(url).catch(() => {})
      } else {
        void activateNativeTransferIt(state, savedTime, shouldResume)
      }
    } else {
      clearMediaElementSources(player.video)
      player.option.type = ext(objStore.obj.name)
      if (savedTime > 0) {
        cancelFallbackRestore = restoreMediaPositionAndPlay(
          player.video,
          savedTime,
          shouldResume,
          () => player.play(),
        )
      }
      player
        .switchUrl(url)
        .finally(() => shouldResume && savedTime === 0 && player.play())
    }

    const { subtitle, danmu } = subtitleAndDanmu()
    let isEnhanceAssMode = false
    const setSubtitleVisible = (visible: boolean) => {
      const type = isEnhanceAssMode ? "ass" : "webvtt"

      switch (type) {
        case "ass":
          player.subtitle.show = false
          player.emit("artplayer-plugin-ass:visible" as keyof Events, visible)
          break

        case "webvtt":
        default:
          player.subtitle.show = visible
          player.emit("artplayer-plugin-ass:visible" as keyof Events, false)
          break
      }
    }
    if (subtitle.length) {
      const innerMenu: Setting[] = [
        {
          name: "setting_subtitle_display",
          html: "Display",
          tooltip: "Show",
          switch: true,
          onSwitch: function (item: Setting) {
            item.tooltip = item.switch ? "Hide" : "Show"
            setSubtitleVisible(!item.switch)

            const menu_sub = this.setting.find("setting_subtitle")
            menu_sub && (menu_sub.tooltip = item.tooltip)

            return !item.switch
          },
        },
      ]
      subtitle.forEach((item, i) => {
        innerMenu.push({
          default: i === 0,
          html: (
            <span
              title={item.name}
              style={{
                "max-width": "200px",
                overflow: "hidden",
                "text-overflow": "ellipsis",
                "word-break": "break-all",
                "white-space": "normal",
                display: "-webkit-box",
                "-webkit-line-clamp": "2",
                "-webkit-box-orient": "vertical",
                "font-size": "12px",
              }}
            >
              {item.name}
            </span>
          ) as HTMLElement,
          name: item.name,
          url: proxyLink(item, true),
        })
      })

      const onSelect = function (this: Artplayer, item: Setting) {
        if (enableEnhanceAss && ext(item.name).toLowerCase() === "ass") {
          isEnhanceAssMode = true
          if (!player.plugins.artplayerPluginAss) {
            const subSeq = switchSeq
            const subUrl = item.url
            void import("~/components/artplayer-plugin-ass").then(
              ({ default: artplayerPluginAss }) => {
                if (cleanedUp || subSeq !== switchSeq) return
                if (!player.plugins.artplayerPluginAss) {
                  player.plugins.add(artplayerPluginAss({ subUrl }))
                } else {
                  player.emit(
                    "artplayer-plugin-ass:switch" as keyof Events,
                    subUrl,
                  )
                }
                setSubtitleVisible(isEnhanceAssMode)
              },
            )
          } else {
            this.emit("artplayer-plugin-ass:switch" as keyof Events, item.url)
            setSubtitleVisible(true)
          }
        } else {
          isEnhanceAssMode = false
          this.subtitle.switch(item.url, { name: item.name })
          this.once("subtitleLoad", setSubtitleVisible.bind(this, true))
        }

        const switcher = innerMenu.find(
          (_) => _.name === "setting_subtitle_display",
        )

        if (switcher && !switcher.switch) switcher.$html?.click?.()

        return switcher?.tooltip
      }
      player.setting.update({
        name: "setting_subtitle",
        html: "Subtitle",
        tooltip: "Show",
        icon: ArtPlayerIconsSubtitle({ size: 24 }) as HTMLElement,
        selector: innerMenu,
        onSelect,
      })
      onSelect.call(player, innerMenu[1])
    } else {
      player.setting.find("setting_subtitle") &&
        player.setting.remove("setting_subtitle")
      setSubtitleVisible(false)
    }

    const existingDanmuku = player.plugins.artplayerPluginDanmuku as
      | ReturnType<
          ReturnType<typeof import("artplayer-plugin-danmuku").default>
        >
      | undefined
    if (existingDanmuku) {
      existingDanmuku.reset()
      existingDanmuku.option.danmuku = []
      existingDanmuku.load(danmu ? proxyLink(danmu, true) : undefined)
    } else if (danmu) {
      const danmuUrl = proxyLink(danmu, true)
      const danmuSeq = switchSeq
      void import("artplayer-plugin-danmuku").then(
        ({ default: artplayerPluginDanmuku }) => {
          if (cleanedUp || danmuSeq !== switchSeq) return
          if (!player.plugins.artplayerPluginDanmuku) {
            player.plugins.add(
              artplayerPluginDanmuku({
                speed: 5,
                opacity: 1,
                fontSize: 25,
                mode: 0,
                antiOverlap: false,
                synchronousPlayback: false,
                theme: "dark",
                heatmap: true,
                ...JSON.parse(localStorage.getItem("danmuku_config") || "{}"),
                emitter: false,
                danmuku: danmuUrl,
              }),
            )
            player.on("artplayerPluginDanmuku:config", (opt) => {
              const {
                speed,
                margin,
                opacity,
                mode,
                modes,
                fontSize,
                antiOverlap,
                synchronousPlayback,
                heatmap,
                visible,
              } = opt as DanmukuOption
              localStorage.setItem(
                "danmuku_config",
                JSON.stringify({
                  speed,
                  margin,
                  opacity,
                  mode,
                  modes,
                  fontSize,
                  antiOverlap,
                  synchronousPlayback,
                  heatmap,
                  visible,
                }),
              )
            })
          }
        },
      )
    }
  }

  const switchUrl = (url: string) => {
    startPlaybackForUrl(url)
  }

  const handleEngineModeChange = (nextMode: VideoEngineMode) => {
    if (nextMode === engineMode()) return
    const savedTime =
      activeEngine() === "compat"
        ? (compatHandle?.getCurrentTimeSec() ?? 0)
        : player?.video.currentTime || 0
    const shouldResume =
      activeEngine() === "compat"
        ? true
        : Boolean(player && (!player.video.paused || player.playing))

    setEngineMode(nextMode)
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(ENGINE_MODE_SESSION_KEY, nextMode)
    }
    startPlaybackForUrl(objStore.raw_url, {
      savedTime,
      shouldResume,
    })
  }

  const handleNonTransferItError = () => {
    if (activeEngine() !== "artplayer" || activeTransferIt) return
    const fileExt = ext(objStore.obj.name).toLowerCase()
    const mediaErrCode = player.video.error?.code

    if (
      mediaErrCode === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED &&
      player.video.crossOrigin
    ) {
      console.log(
        "Error detected. Trying to remove Cross-Origin attribute. Screenshot may not be available.",
      )
      player.video.crossOrigin = null
      player.video.load()
      return
    }

    if (
      engineMode() !== "auto" ||
      nonTransferItCompatTried ||
      STREAM_CUSTOM_EXTS.has(fileExt)
    ) {
      return
    }

    const savedTime = player.video.currentTime || 0
    const shouldResume = !player.video.paused || player.playing
    const triggerCompat = () => {
      void switchToCompat({
        url: objStore.raw_url,
        fileExt,
        offload: shouldBypassTransferItMediaOffload()
          ? undefined
          : objStore.client_offload,
        savedTime,
        shouldResume,
        disableMSE: true,
        autoSwitchedNotice: true,
      })
    }

    if (mediaErrCode === MediaError.MEDIA_ERR_DECODE) {
      nonTransferItCompatTried = true
      triggerCompat()
      return
    }

    if (mediaErrCode === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
      nonTransferItCompatTried = true
      const seq = switchSeq
      const targetUrl = player.video.currentSrc || objStore.raw_url
      void (async () => {
        const probe = await probeMediaUrlPlayable(targetUrl)
        if (
          cleanedUp ||
          seq !== switchSeq ||
          activeEngine() !== "artplayer" ||
          activeTransferIt
        ) {
          return
        }
        if (!probe.playable) {
          console.warn(
            probe.status !== undefined
              ? `Video request returned non-playable HTTP ${probe.status}, skipping compat decoder switch`
              : "Video URL is unreachable or non-playable, skipping compat decoder switch",
          )
          return
        }
        triggerCompat()
      })()
    }
  }

  onMount(() => {
    player = new Artplayer(option)
    createEffect(on(() => objStore.raw_url, switchUrl))
    let auto_fullscreen = false
    switch (searchParams["auto_fullscreen"]) {
      case "true":
        auto_fullscreen = true
        break
      default:
        auto_fullscreen = false
        break
    }
    player.on("ready", () => {
      player.fullscreen = auto_fullscreen
    })
    const onFullscreen = () =>
      setShouldKeepState(player.fullscreen || player.fullscreenWeb)
    player.on("fullscreen", onFullscreen)
    player.on("fullscreenWeb", onFullscreen)
    player.on("video:ended", () => {
      if (!autoNext()) return
      next_video()
    })
    player.on("video:error", () => {
      if (activeTransferIt) {
        handleTransferItError()
      } else {
        handleNonTransferItError()
      }
    })
    player.on("error", () => {
      if (activeTransferIt) {
        handleTransferItError()
      } else {
        handleNonTransferItError()
      }
    })
  })

  onCleanup(() => {
    cleanedUp = true
    switchSeq++
    stopArtPlayerMedia()
    const prevCompat = compatHandle
    compatHandle = null
    void prevCompat?.destroy()
    setShouldKeepState(false)
    if (player) {
      player.fullscreenWeb = false
      player.fullscreen = false
      player.pip && (player.pip = false)
      player.destroy()
    }
  })

  return (
    <VideoBox
      onAutoNextChange={setAutoNext}
      engineMode={engineMode}
      onEngineModeChange={handleEngineModeChange}
    >
      <Box
        w="$full"
        h="60vh"
        id="video-player"
        display={activeEngine() === "artplayer" ? "block" : "none"}
      />
      <Box
        ref={compatContainerRef}
        w="$full"
        h="65vh"
        minH="360px"
        flexShrink={0}
        borderRadius="$md"
        overflow="hidden"
        bg="black"
        id="avplayer-container"
        display={activeEngine() === "compat" ? "block" : "none"}
      />
    </VideoBox>
  )
}

export default Preview

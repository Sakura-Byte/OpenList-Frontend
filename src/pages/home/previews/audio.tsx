import "aplayer/dist/APlayer.min.css"
import "./audio.css"
import APlayer from "aplayer"
import { Box } from "@hope-ui/solid"
import { onCleanup, onMount } from "solid-js"
import { useLink, useRouter, useTitle } from "~/hooks"
import {
  getMainColor,
  getSetting,
  getSettingBool,
  objStore,
  password,
  State,
} from "~/store"
import { ClientOffload, ObjType, StoreObj } from "~/types"
import {
  baseName,
  clearMediaElementSources,
  createTransferItRetryLimiter,
  fetchTransferItOffloadForPath,
  fsGet,
  guessTransferItMimeType,
  isTransferItCapableProvider,
  mintTransferItDirectUrl,
  pathDir,
  pathJoin,
  restoreMediaPositionAndPlay,
  setMediaElementSource,
  shouldBypassTransferItMediaOffload,
} from "~/utils"

interface AudioItem {
  name: string
  artist: string
  url: string
  cover: string
  lrc?: string
  type?: string
  _obj: StoreObj
  _fallbackUrl: string
  _fsPath: string
  _mayOffload: boolean
  _offload?: ClientOffload
}

const Preview = () => {
  const { proxyLink, rawLink, previewPage } = useLink()
  const { pathname, searchParams, isShare } = useRouter()
  let audios = objStore.objs.filter((obj) => obj.type === ObjType.AUDIO)
  if (audios.length === 0 || searchParams["from"] === "search") {
    audios = [objStore.obj]
  }
  const baseDir =
    objStore.state === State.File ? pathDir(pathname()) : pathname()

  let ap: any
  let destroyed = false
  let trackSeq = 0
  let cancelMetadataRestore: (() => void) | undefined
  const retryLimiter = createTransferItRetryLimiter(2, 15_000)
  let activeTrackState: {
    audioObj: AudioItem
    offload: ClientOffload
    mime: string
    seq: number
    recovering: boolean
  } | null = null

  const loadFallbackAudio = (
    audioEl: HTMLAudioElement,
    audioObj: AudioItem,
    savedTime: number,
    shouldResume: boolean,
  ) => {
    activeTrackState = null
    cancelMetadataRestore?.()
    cancelMetadataRestore = undefined
    clearMediaElementSources(audioEl)
    if (savedTime > 0 || shouldResume) {
      cancelMetadataRestore = restoreMediaPositionAndPlay(
        audioEl,
        savedTime,
        shouldResume,
        () => ap?.play(),
      )
    }
    audioEl.src = audioObj._fallbackUrl
    audioEl.load()
  }

  const handleAudioError = () => {
    const state = activeTrackState
    if (destroyed || !state || state.recovering || state.seq !== trackSeq) {
      return
    }
    state.recovering = true
    const audioEl: HTMLAudioElement = ap.audio
    const savedTime = audioEl.currentTime || 0
    const shouldResume = !ap.paused || !audioEl.paused

    if (!retryLimiter.canRetry()) {
      console.warn(
        "Transfer.it audio retry limit reached, falling back to proxy URL",
      )
      loadFallbackAudio(audioEl, state.audioObj, savedTime, shouldResume)
      return
    }

    mintTransferItDirectUrl(state.offload, true)
      .then((freshUrl) => {
        if (destroyed || activeTrackState !== state || state.seq !== trackSeq) {
          return
        }
        state.recovering = false
        cancelMetadataRestore?.()
        cancelMetadataRestore = restoreMediaPositionAndPlay(
          audioEl,
          savedTime,
          shouldResume,
          () => ap?.play(),
        )
        setMediaElementSource(audioEl, freshUrl, state.mime, handleAudioError)
      })
      .catch((err) => {
        console.warn(
          "Transfer.it audio recovery mint failed, falling back to proxy URL:",
          err,
        )
        if (destroyed || activeTrackState !== state || state.seq !== trackSeq) {
          return
        }
        loadFallbackAudio(audioEl, state.audioObj, savedTime, shouldResume)
      })
  }

  const loadTransferItTrack = async (
    audioEl: HTMLAudioElement,
    audioObj: AudioItem,
  ) => {
    const seq = ++trackSeq
    cancelMetadataRestore?.()
    cancelMetadataRestore = undefined
    activeTrackState = null
    retryLimiter.reset()

    // Defer one microtask so constructor's initial switch(0) yields to switch(curIndex)
    await Promise.resolve()
    if (
      destroyed ||
      seq !== trackSeq ||
      ap?.list?.audios?.[ap.list.index] !== audioObj
    ) {
      return
    }

    const shouldResume = !ap.paused || getSettingBool("audio_autoplay")

    let offload = audioObj._offload
    if (!offload && audioObj._mayOffload) {
      offload = await fetchTransferItOffloadForPath(
        audioObj._fsPath,
        password(),
      )
      if (destroyed || seq !== trackSeq) return
      if (offload) {
        audioObj._offload = offload
      } else {
        audioObj._mayOffload = false
      }
    }

    if (!offload) {
      loadFallbackAudio(audioEl, audioObj, 0, shouldResume)
      return
    }

    try {
      const directUrl = await mintTransferItDirectUrl(offload, false)
      if (destroyed || seq !== trackSeq) return
      const mime = guessTransferItMimeType(
        offload.filename || audioObj._obj.name,
        "audio/mpeg",
      )
      activeTrackState = {
        audioObj,
        offload,
        mime,
        seq,
        recovering: false,
      }
      if (shouldResume) {
        cancelMetadataRestore = restoreMediaPositionAndPlay(
          audioEl,
          0,
          true,
          () => ap?.play(),
        )
      }
      setMediaElementSource(audioEl, directUrl, mime, handleAudioError)
    } catch (err) {
      console.warn(
        "Transfer.it audio direct mint failed, falling back to proxy URL:",
        err,
      )
      if (destroyed || seq !== trackSeq) return
      loadFallbackAudio(audioEl, audioObj, 0, shouldResume)
    }
  }

  const objToAudio = (obj: StoreObj): AudioItem => {
    let lrc = undefined
    const lrcObj = objStore.objs.find((o) => {
      return baseName(o.name) === baseName(obj.name) && o.name.endsWith(".lrc")
    })
    if (lrcObj) {
      lrc = proxyLink(lrcObj, true)
    }
    let cover = undefined
    const coverObj = objStore.objs.find((o) => {
      return (
        o.type === ObjType.IMAGE &&
        (baseName(o.name).toLowerCase() === baseName(obj.name).toLowerCase() ||
          baseName(o.name).toLowerCase() === "front" ||
          baseName(o.name).toLowerCase() === "cover" ||
          baseName(o.name).toLowerCase() === "folder")
      )
    })
    if (coverObj) {
      cover = rawLink(coverObj, true)
    } else {
      cover =
        obj.thumb ||
        getSetting("audio_cover") ||
        "https://res.oplist.org/logo/logo.svg"
    }
    const fallbackUrl =
      obj.name === objStore.obj.name ? objStore.raw_url : rawLink(obj, true)
    const bypassOffload = shouldBypassTransferItMediaOffload()
    const currentOffload =
      !bypassOffload &&
      obj.name === objStore.obj.name &&
      objStore.client_offload?.provider === "transferit"
        ? objStore.client_offload
        : undefined
    const mayOffload =
      !bypassOffload &&
      (Boolean(currentOffload) ||
        (!isShare() &&
          obj.size > 0 &&
          isTransferItCapableProvider(objStore.provider, obj)))

    const audio: AudioItem = {
      name: obj.name,
      artist: "Unknown",
      // Use objStore.raw_url for current file (has correct auth tokens from backend)
      // Use rawLink for other files in playlist
      url: fallbackUrl,
      cover: cover,
      lrc: lrc,
      type: mayOffload ? "transferit" : undefined,
      _obj: obj,
      _fallbackUrl: fallbackUrl,
      _fsPath: pathJoin(baseDir, obj.name),
      _mayOffload: mayOffload,
      _offload: currentOffload,
    }
    if (objStore.provider === "NeteaseMusic") {
      const matched = obj.name.match(/((.+)\s-\s)?(.+)\.(mp3|flac)/)
      audio.artist = matched?.[2] || "Unknown"
      audio.name = matched?.[3] || obj.name
      const lrcURL = new URL(previewPage(obj).replace(/\.(mp3|flac)/, ".lrc"))
      audio.lrc = decodeURIComponent(lrcURL.pathname)
    }
    return audio
  }
  onMount(() => {
    ap = new APlayer({
      container: document.querySelector("#audio-player"),
      mini: false,
      autoplay: getSettingBool("audio_autoplay"),
      theme: getMainColor(),
      loop: "all",
      order: "list",
      preload: "auto",
      volume: 1.0,
      mutex: true,
      listFolded: false,
      lrcType: objStore.provider === "NeteaseMusic" ? 1 : 3,
      audio: audios.map(objToAudio),
      customAudioType: {
        transferit: (audioEl: HTMLAudioElement, audioObj: AudioItem) => {
          void loadTransferItTrack(audioEl, audioObj)
        },
      },
    })

    // Apply monkey patch to fix https://github.com/DIYgod/APlayer/issues/283
    const _switch = ap.lrc.switch
    const _update = ap.lrc.update
    ap.lrc.switch = (index: any) => {
      ap.lrc.update = () => {}
      _switch.call(ap.lrc, index)
      ap.lrc.update = _update
    }

    ap.on("error", handleAudioError)

    if (objStore.provider === "NeteaseMusic") {
      ap.on("loadstart", () => {
        const i = ap.list.index
        if (!ap.list.audios[i].lrc) return
        const lrcURL = ap.list.audios[i].lrc
        fsGet(lrcURL).then((resp) => {
          ap.lrc.async = true
          ap.lrc.parsed[i] = undefined
          ap.list.audios[i].lrc = resp.data.raw_url
          ap.lrc.switch(i) // fetch lrc into `parsed`
          ap.list.audios[i].lrc = ""
          ap.lrc.async = false
        })
      })
    }
    const curIndex = audios.findIndex((obj) => obj.name === objStore.obj.name)
    if (curIndex !== -1) {
      ap.list.switch(curIndex)
    }
    if ("mediaSession" in navigator) {
      navigator.mediaSession.setActionHandler("seekto", (evt) =>
        ap.seek(evt.seekTime),
      )
      if (ap.list.audios.length > 1) {
        navigator.mediaSession.setActionHandler("previoustrack", () => {
          ap.skipBack()
        })
        navigator.mediaSession.setActionHandler("nexttrack", () => {
          ap.skipForward()
        })
      }
      ap.on("play", () => {
        const current = ap.list.audios[ap.list.index]
        useTitle(current.name)
        navigator.mediaSession.metadata = new MediaMetadata({
          title: current.name,
          artist: current.artist === "Unknown" ? undefined : current.artist,
          artwork: [
            {
              src: current.cover,
            },
          ],
        })
      })
    }
  })
  onCleanup(() => {
    destroyed = true
    trackSeq++
    cancelMetadataRestore?.()
    cancelMetadataRestore = undefined
    activeTrackState = null
    if (ap?.audio) {
      clearMediaElementSources(ap.audio)
    }
    ap?.destroy()
  })
  return <Box w="$full" id="audio-player" />
}

export default Preview

import {
  Flex,
  VStack,
  Image,
  Anchor,
  Tooltip,
  HStack,
  Switch,
  Icon,
  IconButton,
} from "@hope-ui/solid"
import { For, JSXElement, createSignal, createMemo, Show } from "solid-js"
import { useRouter, useLink, useT, usePath, getGlobalPage } from "~/hooks"
import { getPagination, objStore, setShouldKeepState } from "~/store"
import { ObjType } from "~/types"
import { convertURL, getPlatform, pathDir } from "~/utils"
import Artplayer from "artplayer"
import { SelectWrapper } from "~/components"
import { BsArrowRight } from "solid-icons/bs"

Artplayer.PLAYBACK_RATE = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
Artplayer.REMOVE_SRC_WHEN_DESTROY = true

export const players: {
  icon: string
  name: string
  scheme: string
  platforms: string[]
}[] = [
  {
    icon: "iina",
    name: "IINA",
    scheme: "iina://weblink?url=$edurl",
    platforms: ["MacOS"],
  },
  {
    icon: "potplayer",
    name: "PotPlayer",
    scheme: "potplayer://$durl",
    platforms: ["Windows"],
  },
  {
    icon: "vlc",
    name: "VLC",
    scheme: "vlc://$durl",
    platforms: ["Windows", "MacOS", "Linux", "Android", "iOS"],
  },
  {
    icon: "android",
    name: "Android",
    scheme: "intent:$durl#Intent;type=video/*;S.title=$name;end",
    platforms: ["Android"],
  },
  {
    icon: "nplayer",
    name: "nPlayer",
    scheme: "nplayer-$durl",
    platforms: ["Android", "iOS"],
  },
  {
    icon: "omniplayer",
    name: "OmniPlayer",
    scheme: "omniplayer://weblink?url=$durl",
    platforms: ["MacOS"],
  },
  {
    icon: "figplayer",
    name: "Fig Player",
    scheme: "figplayer://weblink?url=$durl",
    platforms: ["Windows", "MacOS"],
  },
  {
    icon: "vivid",
    name: "Vivid Player",
    scheme: "vividplayer://play?src=direct&u=$edurl&title=$name",
    platforms: ["Windows"],
  },
  {
    icon: "infuse",
    name: "Infuse",
    scheme: "infuse://x-callback-url/play?url=$durl",
    platforms: ["MacOS", "iOS"],
  },
  {
    icon: "fileball",
    name: "Fileball",
    scheme: "filebox://play?url=$durl",
    platforms: ["MacOS", "iOS"],
  },
  {
    icon: "mxplayer",
    name: "MX Player",
    scheme:
      "intent:$durl#Intent;package=com.mxtech.videoplayer.ad;S.title=$name;end",
    platforms: ["Android"],
  },
  {
    icon: "mxplayer-pro",
    name: "MX Player Pro",
    scheme:
      "intent:$durl#Intent;package=com.mxtech.videoplayer.pro;S.title=$name;end",
    platforms: ["Android"],
  },
  {
    icon: "iPlay",
    name: "iPlay",
    scheme: "iplay://play/any?type=url&url=$bdurl",
    platforms: ["iOS"],
  },
  {
    icon: "mpv",
    name: "mpv",
    scheme: "mpv://$edurl",
    platforms: ["Windows", "MacOS", "Linux", "Android"],
  },
]

const MIN_PLAYER_HEIGHT = 180
const MIN_MAX_PLAYER_HEIGHT = 240
const FALLBACK_MAX_PLAYER_HEIGHT = 600
const MAX_VIEWPORT_HEIGHT_RATIO = 0.75

function getMaxPlayerHeight(): number {
  if (typeof window === "undefined") return FALLBACK_MAX_PLAYER_HEIGHT
  // Use layout viewport height rather than visualViewport so pinch-zoom never shrinks the player.
  const viewportHeight =
    window.innerHeight || document.documentElement.clientHeight || 0
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return FALLBACK_MAX_PLAYER_HEIGHT
  }
  return Math.max(
    MIN_MAX_PLAYER_HEIGHT,
    Math.floor(viewportHeight * MAX_VIEWPORT_HEIGHT_RATIO),
  )
}

export const AutoHeightPlugin = (player: Artplayer) => {
  const { $container, $video } = player.template
  // Keep #video-player at a definite, unshrunk height so .art-video-player { height: 100% }
  // never overflows or collapses inside VideoBox's column flex layout on Safari/WebKit.
  $container.style.flexShrink = "0"
  $container.style.minHeight = "0"

  let rafId = 0
  let lastObservedWidth = $container.clientWidth

  const applyHeight = () => {
    if (player.isDestroy || player.fullscreen || player.fullscreenWeb) return
    const width = $container.clientWidth
    const { videoWidth, videoHeight } = $video
    if (width <= 0 || videoWidth <= 0 || videoHeight <= 0) return

    const naturalHeight = (videoHeight * width) / videoWidth
    if (!Number.isFinite(naturalHeight) || naturalHeight <= 0) return

    const maxHeight = getMaxPlayerHeight()
    const minHeight = Math.min(MIN_PLAYER_HEIGHT, maxHeight)
    const height = Math.round(
      Math.max(minHeight, Math.min(naturalHeight, maxHeight)),
    )
    const nextStyleHeight = `${height}px`
    if ($container.style.height !== nextStyleHeight) {
      $container.style.height = nextStyleHeight
    }
    player.emit("autoHeight", height)
  }

  const scheduleUpdate = () => {
    if (player.isDestroy) return
    if (typeof requestAnimationFrame !== "function") {
      applyHeight()
      return
    }
    if (rafId) cancelAnimationFrame(rafId)
    rafId = requestAnimationFrame(() => {
      rafId = 0
      applyHeight()
    })
  }

  let resizeObserver: ResizeObserver | undefined
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect?.width ?? $container.clientWidth
      if (nextWidth <= 0) {
        lastObservedWidth = 0
        return
      }
      if (Math.abs(nextWidth - lastObservedWidth) >= 1) {
        lastObservedWidth = nextWidth
        scheduleUpdate()
      }
    })
    resizeObserver.observe($container)
  }

  player.on("ready", scheduleUpdate)
  player.on("resize", scheduleUpdate)
  player.on("video:loadedmetadata", scheduleUpdate)
  player.on("video:canplay", scheduleUpdate)
  player.on("fullscreen", (state) => {
    if (!state) scheduleUpdate()
  })
  player.on("fullscreenWeb", (state) => {
    if (!state) scheduleUpdate()
  })
  player.proxy($video, "resize", scheduleUpdate)

  player.on("error", () => {
    if ($video.videoWidth > 0 && $video.videoHeight > 0) return
    $container.style.height = ""
  })

  player.on("destroy", () => {
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    resizeObserver?.disconnect()
    resizeObserver = undefined
  })
}

export type VideoEngineMode = "auto" | "artplayer" | "compat"

export const VideoBox = (props: {
  children: JSXElement
  onAutoNextChange: (v: boolean) => void
  engineMode?: () => VideoEngineMode
  onEngineModeChange?: (mode: VideoEngineMode) => void
}) => {
  const { replace, pathname } = useRouter()
  const { currentObjLink } = useLink()
  const { handleFolder } = usePath()
  const [videoName, setVideoName] = createSignal("")
  const videos = createMemo(() => {
    let isLoadMore = true,
      isLast = false
    const videos = objStore.objs.filter((obj) => {
      if (obj.type !== ObjType.VIDEO) return false
      if (obj.name === objStore.obj.name) {
        isLoadMore = false
        isLast = true
        setVideoName(obj.name)
      } else isLast = false
      return true
    })
    if (isLast) {
      isLoadMore = getPagination().type !== "all"
    }
    if (isLoadMore) {
      let path = pathname()
      if (!path.endsWith(objStore.obj.name)) {
        // 单文件分享
        videos.push(objStore.obj)
        setVideoName(objStore.obj.name)
        return videos
      }
      const append = objStore.objs.length > 0
      handleFolder(
        pathDir(path),
        getGlobalPage() + (append ? 1 : 0),
        undefined,
        append,
        false,
        true,
      )
    }
    return videos
  })
  const t = useT()
  let autoNext = localStorage.getItem("video_auto_next")
  if (!autoNext) {
    autoNext = "true"
  }
  props.onAutoNextChange(autoNext === "true")

  const [showAll, setShowAll] = createSignal(
    localStorage.getItem("video_show_all_players") === "true",
  )
  const platform = getPlatform()
  const platformPlayers = createMemo(() => {
    if (showAll() || platform === "Unknown") {
      return players
    }
    return players.filter((p) => p.platforms.includes(platform))
  })

  return (
    <VStack w="$full" spacing="$2">
      {props.children}
      <Show when={videoName() !== "" || props.onEngineModeChange}>
        <HStack spacing="$2" w="$full" flexWrap="wrap" flexShrink={0}>
          <Show when={videoName() !== ""}>
            <SelectWrapper
              onChange={(name: string) => {
                replace(name)
              }}
              value={videoName()}
              options={videos().map((obj) => ({ value: obj.name }))}
            />
            <Switch
              css={{
                whiteSpace: "nowrap",
              }}
              defaultChecked={autoNext === "true"}
              onChange={(e: { currentTarget: HTMLInputElement }) => {
                props.onAutoNextChange(e.currentTarget.checked)
                localStorage.setItem(
                  "video_auto_next",
                  e.currentTarget.checked.toString(),
                )
              }}
            >
              {t("home.preview.auto_next")}
            </Switch>
          </Show>
          <Show when={props.engineMode && props.onEngineModeChange}>
            <SelectWrapper<VideoEngineMode>
              w="185px"
              size="sm"
              value={props.engineMode!()}
              onChange={(mode) => props.onEngineModeChange!(mode)}
              options={[
                { value: "auto", label: t("home.preview.player_engine_auto") },
                {
                  value: "artplayer",
                  label: t("home.preview.player_engine_standard"),
                },
                {
                  value: "compat",
                  label: t("home.preview.player_engine_compat"),
                },
              ]}
            />
          </Show>
        </HStack>
      </Show>
      <Flex
        wrap="wrap"
        gap="$1"
        justifyContent="center"
        alignItems="center"
        flexShrink={0}
      >
        <For each={platformPlayers()}>
          {(item) => {
            return (
              <Tooltip placement="top" withArrow label={item.name}>
                <Anchor
                  // external
                  href={convertURL(item.scheme, {
                    raw_url: objStore.raw_url,
                    name: objStore.obj.name,
                    d_url: currentObjLink(true),
                  })}
                >
                  <Image
                    m="0 auto"
                    boxSize="$8"
                    src={
                      window.__openlistAssetUrl
                        ? window.__openlistAssetUrl(`images/${item.icon}.webp`)
                        : `/images/${item.icon}.webp`
                    }
                  />
                </Anchor>
              </Tooltip>
            )
          }}
        </For>
        <IconButton
          aria-label="Show all players"
          variant="ghost"
          onClick={() => {
            const newShowAll = !showAll()
            setShowAll(newShowAll)
            localStorage.setItem(
              "video_show_all_players",
              newShowAll.toString(),
            )
          }}
          icon={
            <Icon
              as={BsArrowRight}
              boxSize="$6"
              color="accent.500"
              transform={showAll() ? "rotate(180deg)" : "none"}
              transition="transform 0.2s"
            />
          }
        />
      </Flex>
    </VStack>
  )
}

import axios, { Canceler } from "axios"
import {
  appendObjs,
  password,
  ObjStore,
  State,
  getPagination,
  objStore,
  getHistoryKey,
  hasHistory,
  HistoryMap,
  recoverHistory,
  clearHistory,
  me,
  shouldKeepState,
} from "~/store"
import { ObjType } from "~/types"
import {
  fsGet,
  fsList,
  handleRespWithoutNotify,
  log,
  notify,
  pathJoin,
  shouldBypassTransferItMediaOffload,
  warmMintTransferItDirectUrl,
} from "~/utils"
import { useFetch } from "./useFetch"
import { useRouter } from "./useRouter"

let first_fetch = true

let cancelObj: Canceler
let cancelList: Canceler

const IsDirRecord: Record<string, boolean> = {}
let globalPage = 1
export const getGlobalPage = () => {
  return globalPage
}
export const setGlobalPage = (page: number) => {
  globalPage = page
}
export const resetGlobalPage = () => {
  setGlobalPage(1)
}
export const usePath = () => {
  const { pathname, to, searchParams } = useRouter()
  const [, getObj] = useFetch((path: string) =>
    fsGet(
      path,
      password(),
      new axios.CancelToken((c) => {
        cancelObj = c
      }),
    ),
  )
  const pagination = getPagination()
  if (pagination.type === "pagination") {
    setGlobalPage(parseInt(searchParams["page"]) || 1)
  }
  const [, getObjs] = useFetch(
    (arg?: {
      path: string
      index?: number
      size?: number
      force?: boolean
    }) => {
      const page = {
        index: arg?.index,
        size: arg?.size,
      }
      return fsList(
        arg?.path,
        password(),
        page.index,
        page.size,
        arg?.force,
        new axios.CancelToken((c) => {
          cancelList = c
        }),
      )
    },
  )
  // set a path must be a dir
  const setPathAs = (path: string, dir = true, push = false) => {
    if (push) {
      path = pathJoin(pathname(), path)
    }
    if (dir) {
      IsDirRecord[path] = true
    } else {
      delete IsDirRecord[path]
    }
  }

  let retry_pass = false
  const handlePathChange = (
    path: string,
    index?: number,
    rp?: boolean,
    force?: boolean,
  ) => {
    cancelObj?.()
    cancelList?.()
    retry_pass = rp ?? false
    ObjStore.setErr("")
    const cachedReader = (
      HistoryMap.get(getHistoryKey(path, index))?.obj as
        { reader?: unknown } | undefined
    )?.reader
    if (hasHistory(path, index) && !cachedReader) {
      log(`handle [${getHistoryKey(path, index)}] from history`)
      return recoverHistory(path, index)
    } else if (IsDirRecord[path]) {
      log(`handle [${getHistoryKey(path, index)}] as folder`)
      return handleFolder(path, index, undefined, undefined, force)
    } else {
      log(`handle [${getHistoryKey(path, index)}] as obj`)
      return handleObj(path, index)
    }
  }

  const handleObj = async (path: string, index?: number) => {
    shouldKeepState() || ObjStore.setState(State.FetchingObj)
    const resp = await getObj(path)
    handleRespWithoutNotify(
      resp,
      (data) => {
        ObjStore.setObj(data)
        ObjStore.setProvider(data.provider)
        ObjStore.setClientOffload(data.is_dir ? undefined : data.client_offload)
        if (
          !data.is_dir &&
          (data.type === ObjType.VIDEO || data.type === ObjType.AUDIO) &&
          data.client_offload?.provider === "transferit" &&
          !shouldBypassTransferItMediaOffload()
        ) {
          warmMintTransferItDirectUrl(data.client_offload)
        }
        ObjStore.set({
          reader: data.reader,
          search_available: data.search_available ?? false,
        })
        if (data.is_dir) {
          setPathAs(path)
          handleFolder(path, index)
        } else {
          ObjStore.setReadme(data.readme)
          ObjStore.setHeader(data.header)
          ObjStore.setSourceNote("")
          ObjStore.setArchivePasswords([])
          ObjStore.setDirInfo(undefined)
          ObjStore.setRelated(data.related ?? [])
          ObjStore.setRawUrl(data.raw_url)
          ObjStore.set({ download_quota: data.download_quota })
          shouldKeepState() || ObjStore.setState(State.File)
        }
      },
      handleErr,
    )
  }

  const handleFolder = async (
    path: string,
    index?: number,
    size?: number,
    append = false,
    force?: boolean,
    onlyList = false,
  ) => {
    if (!size) {
      size = pagination.size
    }
    if (size !== undefined && pagination.type === "all") {
      size = undefined
    }
    if (!onlyList && !shouldKeepState())
      ObjStore.setState(append ? State.FetchingMore : State.FetchingObjs)
    const resp = await getObjs({ path, index, size, force })
    handleRespWithoutNotify(
      resp,
      (data) => {
        setGlobalPage(index ?? 1)
        if (append) {
          appendObjs(data.content)
        } else {
          ObjStore.setObjs(data.content ?? [])
          ObjStore.setTotal(data.total)
        }
        if (onlyList) {
          return
        }
        const resolvedReadme = data.readme || data.dir_info?.readme || ""
        const resolvedSourceNote =
          data.source_note || data.dir_info?.source_note || ""
        const resolvedPasswords =
          data.archive_passwords && data.archive_passwords.length > 0
            ? data.archive_passwords
            : (data.dir_info?.archive_passwords ?? [])
        ObjStore.setReadme(resolvedReadme)
        ObjStore.setHeader(data.header || "")
        ObjStore.setSourceNote(resolvedSourceNote)
        ObjStore.setArchivePasswords(resolvedPasswords)
        ObjStore.setDirInfo(data.dir_info)
        ObjStore.setWrite(data.write)
        ObjStore.setWriteContentBypass(data.write_content_bypass)
        ObjStore.setProvider(data.provider)
        ObjStore.setClientOffload(undefined)
        ObjStore.setDirectUploadTools(data.direct_upload_tools)
        ObjStore.set({
          reader: data.reader,
          search_available: data.search_available ?? false,
        })
        shouldKeepState() || ObjStore.setState(State.Folder)
      },
      onlyList
        ? (msg: string, code?: number) => {
            if (code !== 403) {
              handleErr(msg, code)
            }
          }
        : handleErr,
    )
  }

  const handleErr = (msg: string, code?: number) => {
    ObjStore.setClientOffload(undefined)
    if (code === 403) {
      ObjStore.setState(State.NeedPassword)
      if (retry_pass) {
        notify.error(msg)
      }
    } else {
      const basePath = me().base_path
      if (
        first_fetch &&
        basePath != "/" &&
        pathname().includes(basePath) &&
        msg.endsWith("object not found")
      ) {
        first_fetch = false
        to(pathname().replace(basePath, ""))
        return
      }
      if (code === undefined || code >= 0) {
        ObjStore.setErr(msg)
      }
    }
  }
  const loadMore = () => {
    return handleFolder(pathname(), globalPage + 1, undefined, true)
  }
  return {
    handlePathChange,
    handleFolder,
    setPathAs,
    refresh: async (retry_pass?: boolean, force?: boolean) => {
      const path = pathname()
      const scroll = window.scrollY
      clearHistory(path, globalPage)
      if (
        pagination.type === "load_more" ||
        pagination.type === "auto_load_more"
      ) {
        const page = globalPage
        resetGlobalPage()
        await handlePathChange(path, globalPage, retry_pass, force)
        while (globalPage < page) {
          await loadMore()
        }
      } else {
        await handlePathChange(path, globalPage, retry_pass, force)
      }
      window.scroll({ top: scroll, behavior: "smooth" })
    },
    loadMore,
    allLoaded: () => globalPage >= Math.ceil(objStore.total / pagination.size),
  }
}

import { DirInfo, DownloadQuota, Obj } from "."
import type { ReaderInfo } from "./jmcomic"

export interface Resp<T> {
  code: number
  message: string
  data: T
}

export type PageResp<T> = Resp<{
  content: T[]
  total: number
}>

export type FsListResp = Resp<{
  content: Obj[]
  total: number
  readme: string
  header: string
  source_note?: string
  archive_passwords?: string[]
  dir_info?: DirInfo
  write: boolean
  write_content_bypass: boolean
  provider: string
  direct_upload_tools?: string[]
  reader?: ReaderInfo
  search_available?: boolean
}>

export type SearchNode = {
  parent: string
  name: string
  is_dir: boolean
  size: number
  path: string
  type: number
}

export type FsSearchResp = Resp<{
  content: SearchNode[]
  total: number
  partial?: boolean
}>

export interface ClientOffload {
  provider: "transferit"
  mint_mode?: "server" | "client"
  path?: string
  password?: string
  filename: string
  size: number
}

export type FsGetResp = Resp<
  Obj & {
    search_available?: boolean
    raw_url: string
    readme: string
    header: string
    provider: string
    related: Obj[]
    download_quota?: DownloadQuota
    client_offload?: ClientOffload
  }
>

export type EmptyResp = Resp<{}>

export type PResp<T> = Promise<Resp<T>>
export type PPageResp<T> = Promise<PageResp<T>>
export type PEmptyResp = Promise<EmptyResp>

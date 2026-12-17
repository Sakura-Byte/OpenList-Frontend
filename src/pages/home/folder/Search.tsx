import { useColorMode } from "@hope-ui/solid"
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from "solid-js"
import { Portal } from "solid-js/web"
import { FileIcon, IClose, ISearch, fileKind } from "~/components/icons-tb"
import { usePath, useRouter, useT, useUtil } from "~/hooks"
import { getSetting, me, objStore, password } from "~/store"
import { SearchNode } from "~/types"
import {
  bus,
  encodePath,
  fsSearch,
  getFileSize,
  handleRespWithoutNotify,
  joinBase,
  pathJoin,
} from "~/utils"
import { isMac } from "~/utils/compatibility"

type ScopeIndex = 0 | 1 | 2
const SCOPES = ["all", "folder", "file"] as const

function highlightName(text: string, query: string) {
  const rawTerms = query
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (rawTerms.length === 0) return [{ t: text, m: false }]

  const seen = new Set<string>()
  const uniqueTerms: string[] = []
  for (const term of rawTerms) {
    const key = term.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      uniqueTerms.push(term)
    }
  }
  uniqueTerms.sort((a, b) => b.length - a.length)
  const escaped = uniqueTerms.map((term) =>
    term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  )
  const regex = new RegExp(`(${escaped.join("|")})`, "gi")
  const parts = text.split(regex)
  return parts
    .filter((part) => part.length > 0)
    .map((part) => ({
      t: part,
      m: seen.has(part.toLowerCase()),
    }))
}

const Search = () => {
  const pageSize = 100
  const t = useT()
  const { isHide } = useUtil()
  const { colorMode } = useColorMode()
  const { pathname, to } = useRouter()
  const { setPathAs } = usePath()

  const [open, setOpen] = createSignal(false)
  const [keywords, setKeywords] = createSignal("")
  const [submittedQuery, setSubmittedQuery] = createSignal("")
  const [scope, setScope] = createSignal<ScopeIndex>(0)
  const [active, setActive] = createSignal(0)
  const [remoteResults, setRemoteResults] = createSignal<SearchNode[]>([])
  const [page, setPage] = createSignal(1)
  const [total, setTotal] = createSignal(0)
  const [partial, setPartial] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [loadingMore, setLoadingMore] = createSignal(false)
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null)
  const [errorIsRateLimit, setErrorIsRateLimit] = createSignal(false)

  let inputEl: HTMLInputElement | undefined
  let listEl: HTMLDivElement | undefined
  let abortController: AbortController | undefined
  let composing = false

  const searchEnabled = createMemo(
    () => getSetting("search_index") !== "none" || objStore.search_available,
  )

  const trimmedKeywords = createMemo(() => keywords().trim())
  const isSubmittedView = createMemo(
    () => Boolean(trimmedKeywords()) && trimmedKeywords() === submittedQuery(),
  )

  // Local instant suggestions / filtering from current folder (zero DB queries)
  const localSuggestions = createMemo<SearchNode[]>(() => {
    const q = trimmedKeywords()
    if (q && isSubmittedView()) return []
    const curParent = pathname()
    const tokens = q ? q.toLowerCase().split(/\s+/).filter(Boolean) : []
    return objStore.objs
      .filter((o) => !isHide(o))
      .filter((o) =>
        scope() === 0 ? true : scope() === 1 ? o.is_dir : !o.is_dir,
      )
      .filter((o) => {
        if (tokens.length === 0) return true
        const lower = o.name.toLowerCase()
        return tokens.every((tok) => lower.includes(tok))
      })
      .slice(0, tokens.length > 0 ? 20 : 12)
      .map((o) => ({
        parent: curParent,
        name: o.name,
        is_dir: o.is_dir,
        size: o.size,
        type: o.type,
        path: encodePath(pathJoin(curParent, o.name)),
      }))
  })

  const displayResults = createMemo(() =>
    isSubmittedView() ? remoteResults() : localSuggestions(),
  )

  const hasSearchRow = createMemo(
    () => Boolean(trimmedKeywords()) && !isSubmittedView() && searchEnabled(),
  )
  const rowOffset = createMemo(() => (hasSearchRow() ? 1 : 0))
  const enterAction = createMemo<"search" | "open" | null>(() => {
    if (isSubmittedView() && errorMsg()) return "search"
    if (hasSearchRow() && active() === 0) return "search"
    return displayResults()[active() - rowOffset()] ? "open" : null
  })

  const cancelInFlight = () => {
    abortController?.abort()
    abortController = undefined
    setLoading(false)
    setLoadingMore(false)
  }

  const resetRemoteState = () => {
    setSubmittedQuery("")
    setRemoteResults([])
    setPage(1)
    setTotal(0)
    setErrorMsg(null)
    setErrorIsRateLimit(false)
    setActive(0)
  }

  const close = () => {
    cancelInFlight()
    setOpen(false)
  }

  const onTool = (name: string) => {
    if (name === "search") {
      setOpen(true)
    }
  }
  bus.on("tool", onTool)

  const onGlobalKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || (isMac && e.metaKey)) && e.key.toLowerCase() === "k") {
      e.preventDefault()
      if (open()) {
        close()
      } else {
        setOpen(true)
      }
      return
    }
    if (e.key === "Escape" && open()) {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  }
  window.addEventListener("keydown", onGlobalKeyDown, true)

  onCleanup(() => {
    bus.off("tool", onTool)
    window.removeEventListener("keydown", onGlobalKeyDown, true)
    cancelInFlight()
  })

  createEffect(() => {
    if (!open()) return
    queueMicrotask(() => inputEl?.focus())
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    onCleanup(() => {
      document.body.style.overflow = prevOverflow
    })
  })

  const runSearch = async (
    kw: string,
    sc: ScopeIndex,
    targetPage = 1,
    append = false,
  ) => {
    const trimmed = kw.trim()
    if (!trimmed || !searchEnabled()) {
      resetRemoteState()
      setLoading(false)
      setLoadingMore(false)
      return
    }
    abortController?.abort()
    const controller = new AbortController()
    abortController = controller
    setSubmittedQuery(trimmed)
    setErrorMsg(null)
    setErrorIsRateLimit(false)
    if (append) {
      setLoadingMore(true)
    } else {
      setLoading(true)
      setRemoteResults([])
      setTotal(0)
      setPage(1)
      setActive(0)
    }

    try {
      const resp = await fsSearch(
        pathname(),
        trimmed,
        password(),
        sc,
        targetPage,
        pageSize,
        controller.signal,
      )
      if (controller.signal.aborted || resp.code === -1) return
      handleRespWithoutNotify(
        resp,
        (data) => {
          const content = data.content ?? []
          const base = (me().base_path || "").replace(/\/+$/, "")
          content.forEach((node) => {
            if (
              base &&
              (node.parent === base || node.parent.startsWith(base + "/"))
            ) {
              node.parent = node.parent.slice(base.length) || "/"
            }
            node.path = encodePath(pathJoin(node.parent, node.name))
          })
          setPartial(data.partial === true)
          setTotal(typeof data.total === "number" ? data.total : content.length)
          setPage(targetPage)
          if (append) {
            setRemoteResults((prev) => [...prev, ...content])
          } else {
            setRemoteResults(content)
            setActive(0)
          }
        },
        (msg, code) => {
          if (code === -1) return
          if (code === 429) {
            setErrorIsRateLimit(true)
            setErrorMsg(t("home.search.rate_limited"))
          } else {
            setErrorIsRateLimit(false)
            setErrorMsg(
              t("home.search.failed", { msg: msg || String(code ?? "") }),
            )
          }
          if (!append) {
            setRemoteResults([])
            setTotal(0)
          }
        },
      )
    } catch {
      if (!controller.signal.aborted && !append) {
        setErrorMsg(t("home.search.failed", { msg: "Network error" }))
      }
    } finally {
      if (abortController === controller) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }

  const submitSearch = () => {
    void runSearch(keywords(), scope(), 1, false)
  }

  const loadMore = () => {
    if (
      loading() ||
      loadingMore() ||
      !isSubmittedView() ||
      remoteResults().length >= total()
    ) {
      return
    }
    void runSearch(submittedQuery(), scope(), page() + 1, true)
  }

  const switchScope = (next: ScopeIndex) => {
    setScope(next)
    setActive(0)
    if (isSubmittedView() && searchEnabled()) {
      void runSearch(submittedQuery(), next, 1, false)
    }
  }

  const selectNode = (node?: SearchNode) => {
    if (!node) return
    setPathAs(node.path, node.is_dir)
    close()
    to(isSubmittedView() ? `${node.path}?from=search` : node.path)
  }

  const onInputKeyDown = (e: KeyboardEvent) => {
    const list = displayResults()
    const offset = rowOffset()
    const n = list.length + offset
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActive((i) => (n ? (i + 1) % n : 0))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActive((i) => (n ? (i - 1 + n) % n : 0))
    } else if (e.key === "Enter") {
      if (e.isComposing || composing) return
      e.preventDefault()
      if (isSubmittedView() && errorMsg() && searchEnabled()) {
        submitSearch()
      } else if (hasSearchRow() && active() === 0) {
        submitSearch()
      } else {
        selectNode(list[active() - offset])
      }
    } else if (e.key === "Tab") {
      e.preventDefault()
      const next = ((scope() + (e.shiftKey ? 2 : 1)) % 3) as ScopeIndex
      switchScope(next)
    }
  }

  createEffect(() => {
    const idx = active()
    listEl
      ?.querySelector<HTMLElement>(`[data-hit-index="${idx}"]`)
      ?.scrollIntoView({ block: "nearest" })
  })

  return (
    <Show when={open()}>
      <Portal>
        <div
          class="ol-modern-scope ol-overlay ol-overlay--palette"
          data-modern-theme={colorMode() === "dark" ? "dark" : "light"}
          onClick={(e) => e.target === e.currentTarget && close()}
        >
          <div
            class="ol-palette"
            role="dialog"
            aria-modal="true"
            aria-label={t("home.search.search")}
          >
            <form
              class="ol-palette__input"
              onSubmit={(e) => {
                e.preventDefault()
                submitSearch()
              }}
            >
              <ISearch size={18} />
              <input
                ref={inputEl}
                id="search-input"
                type="search"
                enterkeyhint="search"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="off"
                spellcheck={false}
                value={keywords()}
                placeholder={t("home.search.placeholder")}
                onCompositionStart={() => {
                  composing = true
                }}
                onCompositionEnd={() => {
                  composing = false
                }}
                onInput={(e) => {
                  const val = e.currentTarget.value
                  setKeywords(val)
                  setActive(0)
                  if (!val.trim()) {
                    cancelInFlight()
                    resetRemoteState()
                  }
                }}
                onKeyDown={onInputKeyDown}
              />
              <Show when={keywords().length > 0}>
                <button
                  type="button"
                  class="ol-icon-btn ol-palette__clear"
                  title={t("home.search.clear")}
                  aria-label={t("home.search.clear")}
                  onClick={() => {
                    cancelInFlight()
                    setKeywords("")
                    resetRemoteState()
                    inputEl?.focus()
                  }}
                >
                  <IClose size={16} />
                </button>
              </Show>
              <Show when={searchEnabled()}>
                <button
                  type="submit"
                  class="ol-btn ol-btn--primary ol-palette__submit"
                  disabled={!trimmedKeywords() || loading()}
                >
                  {t("home.search.submit")}
                </button>
              </Show>
              <button
                type="button"
                class="ol-icon-btn ol-palette__close"
                title={`${t("home.search.close")} (Esc)`}
                aria-label={t("home.search.close")}
                onClick={close}
              >
                <IClose size={18} />
              </button>
            </form>

            <div class="ol-palette__scopes">
              <div class="ol-palette__scope-group" role="group">
                <For each={SCOPES}>
                  {(sc, idx) => (
                    <button
                      type="button"
                      class="ol-scope"
                      aria-pressed={scope() === idx()}
                      onClick={() => {
                        switchScope(idx() as ScopeIndex)
                        inputEl?.focus()
                      }}
                    >
                      {t(`home.search.scopes.${sc}`)}
                    </button>
                  )}
                </For>
              </div>
              <Show
                when={
                  isSubmittedView() && !loading() && !errorMsg() && total() > 0
                }
              >
                <span class="ol-palette__count ol-tabular">
                  {t("home.search.total_count", {
                    count: String(total()) + (partial() ? "+" : ""),
                  })}
                </span>
              </Show>
            </div>

            <div class="ol-palette__list" role="listbox" ref={listEl}>
              <Show when={trimmedKeywords() && !searchEnabled()}>
                <div
                  class={
                    localSuggestions().length > 0
                      ? "ol-palette__section-label"
                      : "ol-empty"
                  }
                >
                  {t("home.search.disabled_hint")}
                </div>
              </Show>
              <Show when={errorMsg()}>
                <div
                  class="ol-palette__error"
                  data-rate-limit={errorIsRateLimit()}
                  role="alert"
                >
                  <span>{errorMsg()}</span>
                  <button type="button" class="ol-btn" onClick={submitSearch}>
                    {t("home.search.submit")}
                  </button>
                </div>
              </Show>

              <Show when={hasSearchRow()}>
                <button
                  type="button"
                  class="ol-palette__prompt"
                  role="option"
                  data-hit-index={0}
                  data-active={active() === 0}
                  aria-selected={active() === 0}
                  onMouseMove={() => setActive(0)}
                  onClick={submitSearch}
                >
                  <ISearch size={15} />
                  <span class="ol-palette__prompt-text">
                    {t("home.search.search_all", { query: trimmedKeywords() })}
                  </span>
                  <kbd class="ol-kbd">Enter</kbd>
                </button>
                <Show when={localSuggestions().length > 0}>
                  <div class="ol-palette__section-label">
                    {t("home.search.local_matches")}
                  </div>
                </Show>
              </Show>

              <Show
                when={!loading()}
                fallback={
                  <div class="ol-empty">{t("home.search.searching")}</div>
                }
              >
                <Show
                  when={displayResults().length > 0}
                  fallback={
                    <Show
                      when={
                        !trimmedKeywords() || (isSubmittedView() && !errorMsg())
                      }
                    >
                      <div class="ol-empty">{t("home.search.no_result")}</div>
                    </Show>
                  }
                >
                  <For each={displayResults()}>
                    {(item, i) => (
                      <a
                        class="ol-hit"
                        role="option"
                        href={joinBase(
                          isSubmittedView()
                            ? `${item.path}?from=search`
                            : item.path,
                        )}
                        data-hit-index={i() + rowOffset()}
                        data-active={active() === i() + rowOffset()}
                        aria-selected={active() === i() + rowOffset()}
                        onMouseMove={() => setActive(i() + rowOffset())}
                        onMouseEnter={() => setPathAs(item.path, item.is_dir)}
                        onClick={(e) => {
                          if (
                            e.button === 0 &&
                            !e.ctrlKey &&
                            !e.metaKey &&
                            !e.shiftKey
                          ) {
                            e.preventDefault()
                            selectNode(item)
                          }
                        }}
                      >
                        <FileIcon
                          kind={fileKind(item.name, item.is_dir, item.type)}
                          size={20}
                        />
                        <span class="ol-hit__text">
                          <span class="ol-hit__name">
                            <For each={highlightName(item.name, keywords())}>
                              {(seg) => (seg.m ? <mark>{seg.t}</mark> : seg.t)}
                            </For>
                          </span>
                          <span class="ol-hit__path">{item.parent}</span>
                        </span>
                        <Show when={!item.is_dir && item.size > 0}>
                          <span class="ol-hit__size">
                            {getFileSize(item.size)}
                          </span>
                        </Show>
                      </a>
                    )}
                  </For>
                  <Show
                    when={
                      isSubmittedView() &&
                      !loading() &&
                      !errorMsg() &&
                      remoteResults().length < total()
                    }
                  >
                    <button
                      type="button"
                      class="ol-btn ol-palette__more"
                      disabled={loadingMore()}
                      onClick={loadMore}
                    >
                      {loadingMore()
                        ? t("home.search.searching")
                        : t("home.load_more")}
                    </button>
                  </Show>
                </Show>
              </Show>
            </div>

            <div class="ol-palette__foot">
              <span>
                <kbd class="ol-kbd">↑</kbd>
                <kbd class="ol-kbd">↓</kbd>
                {t("home.search.hint_select")}
              </span>
              <Show when={enterAction()}>
                {(a) => (
                  <span>
                    <kbd class="ol-kbd">Enter</kbd>
                    {a() === "search"
                      ? t("home.search.submit")
                      : t("home.search.open")}
                  </span>
                )}
              </Show>
              <span>
                <kbd class="ol-kbd">Tab</kbd>
                {t("home.search.hint_scope")}
              </span>
              <span>
                <kbd class="ol-kbd">Esc</kbd>
                {t("home.search.close")}
              </span>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  )
}

export { Search }

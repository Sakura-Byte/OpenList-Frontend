import { For, JSX, Show, createMemo, createSignal } from "solid-js"
import { LinkWithBase } from "~/components"
import { ModernDialog } from "~/components/NoticeModal"
import { ICheck, IClose, ICopy, IExternal, IEye } from "~/components/icons-tb"
import { useRouter, useT } from "~/hooks"
import {
  State,
  getPromotionsForSlot,
  getSetting,
  getSettingBool,
  objStore,
} from "~/store"
import { Promotion } from "~/types"

const INLINE_TOKEN_RE =
  /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|(https?:\/\/[^\s<>]+)|([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g

function trimTrailingPunct(rawUrl: string): {
  url: string
  trailing: string
} {
  const m = rawUrl.match(/^(.*?)([.,;:!?，。；：！？]+)$/)
  if (!m) return { url: rawUrl, trailing: "" }
  return { url: m[1], trailing: m[2] }
}

function renderInlineSegments(
  text: string,
  onCopy: (val: string) => void,
  copiedVal: () => string | null,
  copyLabel: string,
  copiedLabel: string,
): JSX.Element[] {
  const out: JSX.Element[] = []
  if (!text) return out

  let lastIndex = 0
  INLINE_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index))
    }
    if (match[1] && match[2]) {
      out.push(
        <a
          class="ol-fact__link"
          href={match[2]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {match[1]}
        </a>,
      )
    } else if (match[3]) {
      const snippet = match[3]
      const isCopied = () => copiedVal() === snippet
      out.push(
        <button
          type="button"
          class="ol-pw ol-sponsor-copy"
          data-copied={isCopied()}
          title={copyLabel}
          onClick={() => onCopy(snippet)}
        >
          <span>{snippet}</span>
          {isCopied() ? <ICheck size={13} /> : <ICopy size={13} />}
          <Show when={isCopied()}>
            <span class="ol-sponsor-copy__tag">{copiedLabel}</span>
          </Show>
        </button>,
      )
    } else if (match[4]) {
      const { url, trailing } = trimTrailingPunct(match[4])
      out.push(
        <a
          class="ol-fact__link"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {url}
        </a>,
      )
      if (trailing) out.push(trailing)
    } else if (match[5]) {
      const email = match[5]
      out.push(
        <a class="ol-fact__link" href={`mailto:${email}`}>
          {email}
        </a>,
      )
    }
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex))
  }
  return out
}

function renderRichLine(
  line: string,
  onCopy: (val: string) => void,
  copiedVal: () => string | null,
  copyLabel: string,
  copiedLabel: string,
): JSX.Element[] {
  const sepMatch = line.match(/^([^：:]{2,24})([：:])(.*)$/)
  if (
    sepMatch &&
    !sepMatch[1].includes("http") &&
    !sepMatch[1].includes("`") &&
    !sepMatch[1].includes("[")
  ) {
    const [, lead, sep, rest] = sepMatch
    return [
      <strong>{lead}</strong>,
      sep,
      ...renderInlineSegments(rest, onCopy, copiedVal, copyLabel, copiedLabel),
    ]
  }
  return renderInlineSegments(line, onCopy, copiedVal, copyLabel, copiedLabel)
}

export const SubdirSponsorPanel = (props: { hasCurrentReadme: boolean }) => {
  const t = useT()
  const { pathname, isShare } = useRouter()

  const [activeCard, setActiveCard] = createSignal<Promotion | null>(null)
  const [copiedVal, setCopiedVal] = createSignal<string | null>(null)

  const paymentCards = createMemo(() =>
    getPromotionsForSlot("subdir_sponsor", pathname()),
  )

  const visible = createMemo(() => {
    if (isShare() || pathname() === "/" || props.hasCurrentReadme) return false
    if (
      ![State.Folder, State.FetchingMore, State.File].includes(objStore.state)
    )
      return false
    return paymentCards().length > 0 || getSettingBool("subdir_sponsor_enabled")
  })

  const title = () =>
    getSetting("subdir_sponsor_title") || t("home.subdir_sponsor.default_title")

  const descLines = createMemo(() =>
    (getSetting("subdir_sponsor_desc") || t("home.subdir_sponsor.default_desc"))
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  )

  const ctaText = () =>
    getSetting("subdir_sponsor_cta_text") ||
    t("home.subdir_sponsor.default_cta")

  const ctaUrl = () => getSetting("subdir_sponsor_cta_url") || "/#sponsor"

  const copySnippet = async (val: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val)
      } else {
        const input = document.createElement("textarea")
        input.value = val
        input.style.position = "fixed"
        input.style.opacity = "0"
        document.body.appendChild(input)
        input.select()
        document.execCommand("copy")
        document.body.removeChild(input)
      }
    } catch {
      /* ignore clipboard restrictions */
    }
    setCopiedVal(val)
    window.setTimeout(() => {
      setCopiedVal((cur) => (cur === val ? null : cur))
    }, 1600)
  }

  return (
    <Show when={visible()}>
      <section class="ol-sheet ol-sponsor-panel" data-nosnippet>
        <div class="ol-sponsor-panel__head">
          <span class="ol-sponsor-panel__title">{title()}</span>
          <div class="ol-sponsor-panel__head-actions">
            <Show
              when={ctaUrl() !== "/#sponsor"}
              fallback={
                <LinkWithBase class="ol-btn ol-btn--primary" href="/#sponsor">
                  {ctaText()}
                </LinkWithBase>
              }
            >
              <Show
                when={ctaUrl().startsWith("/")}
                fallback={
                  <a
                    class="ol-btn ol-btn--primary"
                    href={ctaUrl()}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{ctaText()}</span>
                    <IExternal size={14} />
                  </a>
                }
              >
                <LinkWithBase class="ol-btn ol-btn--primary" href={ctaUrl()}>
                  {ctaText()}
                </LinkWithBase>
              </Show>
              <LinkWithBase class="ol-btn ol-btn--ghost" href="/#sponsor">
                {t("home.subdir_sponsor.full_guide")}
              </LinkWithBase>
            </Show>
          </div>
        </div>

        <Show when={descLines().length > 0}>
          <div class="ol-sponsor-perks">
            <For each={descLines()}>
              {(line) => (
                <div class="ol-sponsor-perks__item">
                  <ICheck size={14} class="ol-sponsor-perks__ico" />
                  <span class="ol-sponsor-perks__text">
                    {renderRichLine(
                      line,
                      copySnippet,
                      copiedVal,
                      t("home.subdir_sponsor.copy_address"),
                      t("home.subdir_sponsor.copied"),
                    )}
                  </span>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show when={paymentCards().length > 0}>
          <div class="ol-sponsor-grid">
            <For each={paymentCards()}>
              {(ad) => {
                const isDirectExternal = () => Boolean(ad.cta_url) && !ad.image
                const piece = () => ad.track_piece || ad.title || String(ad.id)
                return (
                  <Show
                    when={isDirectExternal()}
                    fallback={
                      <button
                        type="button"
                        class="ol-sponsor-card"
                        onClick={() => setActiveCard(ad)}
                        data-track-content=""
                        data-content-name={ad.track_name || "subdir_sponsor"}
                        data-content-piece={piece()}
                      >
                        <span class="ol-sponsor-card__title">{ad.title}</span>
                        <Show when={ad.subtitle}>
                          <span class="ol-sponsor-card__sub">
                            {ad.subtitle}
                          </span>
                        </Show>
                        <span class="ol-sponsor-card__cta">
                          <span>
                            {ad.cta_text ||
                              t("home.subdir_sponsor.view_details")}
                          </span>
                          <IEye size={14} />
                        </span>
                      </button>
                    }
                  >
                    <a
                      class="ol-sponsor-card"
                      href={ad.cta_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-track-content=""
                      data-content-name={ad.track_name || "subdir_sponsor"}
                      data-content-piece={piece()}
                    >
                      <span class="ol-sponsor-card__title">{ad.title}</span>
                      <Show when={ad.subtitle}>
                        <span class="ol-sponsor-card__sub">{ad.subtitle}</span>
                      </Show>
                      <span class="ol-sponsor-card__cta">
                        <span>
                          {ad.cta_text || t("home.subdir_sponsor.default_cta")}
                        </span>
                        <IExternal size={14} />
                      </span>
                    </a>
                  </Show>
                )
              }}
            </For>
          </div>
        </Show>
      </section>

      <ModernDialog
        open={Boolean(activeCard())}
        onClose={() => setActiveCard(null)}
        class="ol-dialog--sponsor"
        labelledBy="ol-sponsor-modal-title"
      >
        <Show when={activeCard()}>
          {(card) => {
            const bodyLines = () =>
              (card().body || "")
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
            return (
              <>
                <div class="ol-dialog__head">
                  <h2 class="ol-dialog__title" id="ol-sponsor-modal-title">
                    {card().title}
                    <Show when={card().subtitle}>
                      <span class="ol-dialog__sub">{card().subtitle}</span>
                    </Show>
                  </h2>
                  <button
                    type="button"
                    class="ol-icon-btn"
                    title={t("home.promo.close")}
                    aria-label={t("home.promo.close")}
                    onClick={() => setActiveCard(null)}
                  >
                    <IClose size={18} />
                  </button>
                </div>

                <div class="ol-dialog__body">
                  <Show when={card().image}>
                    <div class="ol-sponsor-qr">
                      <img
                        src={card().image}
                        alt={t("home.subdir_sponsor.qr_alt")}
                      />
                    </div>
                  </Show>
                  <Show when={bodyLines().length > 0}>
                    <div class="ol-sponsor-modal__lines">
                      <For each={bodyLines()}>
                        {(line) => (
                          <div class="ol-sponsor-modal__line">
                            {renderRichLine(
                              line,
                              copySnippet,
                              copiedVal,
                              t("home.subdir_sponsor.copy_address"),
                              t("home.subdir_sponsor.copied"),
                            )}
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>

                <div class="ol-dialog__foot">
                  <Show
                    when={card().cta_url}
                    fallback={
                      <Show when={/^https?:\/\//i.test(ctaUrl())}>
                        <a
                          class="ol-btn ol-btn--primary"
                          href={ctaUrl()}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{ctaText()}</span>
                          <IExternal size={14} />
                        </a>
                      </Show>
                    }
                  >
                    <a
                      class="ol-btn ol-btn--primary"
                      href={card().cta_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>
                        {card().cta_text ||
                          t("home.subdir_sponsor.default_cta")}
                      </span>
                      <IExternal size={14} />
                    </a>
                  </Show>
                  <button
                    type="button"
                    class="ol-btn"
                    onClick={() => setActiveCard(null)}
                  >
                    {t("home.promo.close")}
                  </button>
                </div>
              </>
            )
          }}
        </Show>
      </ModernDialog>
    </Show>
  )
}

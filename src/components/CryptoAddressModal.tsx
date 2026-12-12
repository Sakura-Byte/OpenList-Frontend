import {
  Component,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js"
import { ModernDialog } from "~/components/NoticeModal"
import {
  IAlert,
  ICheck,
  IClose,
  ICopy,
  IShieldCheck,
} from "~/components/icons-tb"
import { useT } from "~/hooks"
import {
  type CryptoAddressInfo,
  secureCopyCryptoAddress,
  verifyPastedCryptoAddress,
} from "~/utils/crypto_address"

export interface CryptoVerifyTarget {
  info: CryptoAddressInfo
  tamperReason?: "dom" | "clipboard"
  tamperedActual?: string
}

export const CryptoAddressVerifyView: Component<{
  target: CryptoVerifyTarget
  onBack?: () => void
  onClose: () => void
}> = (props) => {
  const t = useT()
  const [qrDataUrl, setQrDataUrl] = createSignal("")
  const [qrFailed, setQrFailed] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  const [pastedInput, setPastedInput] = createSignal("")
  const [tamperState, setTamperState] = createSignal<{
    reason: "dom" | "clipboard"
    actual?: string
  } | null>(null)
  let copyTimer: number | undefined

  const info = () => props.target.info

  onCleanup(() => {
    if (copyTimer) window.clearTimeout(copyTimer)
  })

  createEffect(
    on(
      () => props.target,
      (target) => {
        setCopied(false)
        setPastedInput("")
        setQrFailed(false)
        setTamperState(
          target.tamperReason
            ? { reason: target.tamperReason, actual: target.tamperedActual }
            : null,
        )

        const addr = target.info.address
        let cancelled = false
        setQrDataUrl("")
        import("qrcode")
          .then(({ default: QRCode }) =>
            QRCode.toDataURL(addr, {
              width: 240,
              margin: 1,
              errorCorrectionLevel: "M",
            }),
          )
          .then((url) => {
            if (!cancelled) setQrDataUrl(url)
          })
          .catch(() => {
            if (!cancelled) setQrFailed(true)
          })

        onCleanup(() => {
          cancelled = true
        })
      },
    ),
  )

  const pasteResult = createMemo(() =>
    verifyPastedCryptoAddress(pastedInput(), info().address),
  )

  const handleCopy = async () => {
    const targetAddr = info().address
    const res = await secureCopyCryptoAddress(targetAddr, {
      onDelayedTamper: (actual) => {
        setCopied(false)
        setTamperState({ reason: "clipboard", actual })
      },
    })
    if (res.tampered) {
      setCopied(false)
      setTamperState({
        reason: res.domTampered ? "dom" : "clipboard",
        actual: res.tamperedActual,
      })
      return
    }
    if (res.ok) {
      setTamperState((prev) => (prev?.reason === "clipboard" ? null : prev))
      setCopied(true)
      if (copyTimer) window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => setCopied(false), 4500)
    }
  }

  const handleManualAddressCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return
    e.clipboardData.setData("text/plain", info().address)
    e.preventDefault()
  }

  return (
    <>
      <div class="ol-dialog__head">
        <h2 class="ol-dialog__title" id="ol-crypto-modal-title">
          <span class="ol-crypto-verify__heading">
            <span class="ol-crypto-badge" data-network={info().network}>
              {info().network}
            </span>
            <span>{t("home.crypto.modal_title")}</span>
          </span>
          <span class="ol-dialog__sub">
            {t("home.crypto.fingerprint_label", { fp: info().fingerprint })}
          </span>
        </h2>
        <button
          type="button"
          class="ol-icon-btn"
          title={t("home.promo.close")}
          aria-label={t("home.promo.close")}
          onClick={props.onClose}
        >
          <IClose size={18} />
        </button>
      </div>

      <div class="ol-dialog__body ol-crypto-verify__body">
        <Show when={tamperState()}>
          {(tamper) => (
            <div class="ol-crypto-alert ol-crypto-alert--danger" role="alert">
              <IAlert size={16} class="ol-crypto-alert__ico" />
              <div class="ol-crypto-alert__content">
                <div class="ol-crypto-alert__title">
                  {tamper().reason === "dom"
                    ? t("home.crypto.tamper_dom_title")
                    : t("home.crypto.tamper_clipboard_title")}
                </div>
                <div class="ol-crypto-alert__desc">
                  {t("home.crypto.tamper_desc")}
                </div>
                <Show when={tamper().actual}>
                  <div class="ol-crypto-alert__observed">
                    {t("home.crypto.observed_value")}{" "}
                    <code>{tamper().actual}</code>
                  </div>
                </Show>
              </div>
            </div>
          )}
        </Show>

        <div class="ol-crypto-verify__qr-wrap">
          <Show
            when={qrDataUrl()}
            fallback={
              <div class="ol-crypto-verify__qr-placeholder">
                {qrFailed()
                  ? t("home.crypto.qr_failed")
                  : t("home.crypto.qr_generating")}
              </div>
            }
          >
            <div class="ol-sponsor-qr ol-crypto-verify__qr">
              <img src={qrDataUrl()} alt={t("home.crypto.qr_alt")} />
            </div>
          </Show>
          <div class="ol-crypto-verify__qr-caption">
            {t("home.crypto.qr_caption")}
          </div>
        </div>

        <div class="ol-crypto-verify__box">
          <div class="ol-crypto-verify__box-head">
            <span class="ol-crypto-verify__label">
              {t("home.crypto.official_address", { network: info().network })}
            </span>
            <button
              type="button"
              class="ol-btn ol-btn--sm ol-crypto-verify__copy-btn"
              classList={{ "ol-btn--primary": !copied() }}
              data-copied={copied()}
              onClick={handleCopy}
            >
              {copied() ? <ICheck size={14} /> : <ICopy size={14} />}
              <span>
                {copied()
                  ? t("home.crypto.copied_short", { fp: info().fingerprint })
                  : t("home.crypto.copy")}
              </span>
            </button>
          </div>
          <code class="ol-crypto-verify__addr" onCopy={handleManualAddressCopy}>
            <span class="ol-crypto-addr__hl">{info().head}</span>
            <span class="ol-crypto-addr__mid">{info().mid}</span>
            <span class="ol-crypto-addr__hl">{info().tail}</span>
          </code>
        </div>

        <div class="ol-crypto-verify__check">
          <label
            class="ol-crypto-verify__check-head"
            for="ol-crypto-paste-check"
          >
            <IShieldCheck size={15} />
            <span>{t("home.crypto.paste_check_label")}</span>
          </label>
          <div class="ol-crypto-verify__input-row">
            <input
              id="ol-crypto-paste-check"
              type="text"
              class="ol-crypto-input"
              value={pastedInput()}
              onInput={(e) => setPastedInput(e.currentTarget.value)}
              placeholder={t("home.crypto.paste_check_placeholder")}
              spellcheck={false}
              autocomplete="off"
              autocapitalize="off"
            />
            <Show when={pastedInput()}>
              <button
                type="button"
                class="ol-btn ol-btn--sm"
                onClick={() => setPastedInput("")}
              >
                {t("home.crypto.clear")}
              </button>
            </Show>
          </div>

          <Show when={pasteResult().status === "match"}>
            <div class="ol-crypto-status ol-crypto-status--ok" role="status">
              <ICheck size={15} />
              <span>{t("home.crypto.paste_match")}</span>
            </div>
          </Show>
          <Show when={pasteResult().status === "whitespace_only"}>
            <div class="ol-crypto-status ol-crypto-status--warn" role="status">
              <IAlert size={15} />
              <span>{t("home.crypto.paste_whitespace")}</span>
            </div>
          </Show>
          <Show when={pasteResult().status === "invisible_chars"}>
            <div class="ol-crypto-status ol-crypto-status--danger" role="alert">
              <IAlert size={15} />
              <span>{t("home.crypto.paste_invisible")}</span>
            </div>
          </Show>
          <Show when={pasteResult().status === "mismatch"}>
            <div class="ol-crypto-status ol-crypto-status--danger" role="alert">
              <IAlert size={15} />
              <span>
                {t("home.crypto.paste_mismatch", {
                  actual: pasteResult().actualFp || "",
                })}
              </span>
            </div>
          </Show>
        </div>

        <p class="ol-crypto-verify__tip">{t("home.crypto.security_note")}</p>
      </div>

      <div class="ol-dialog__foot">
        <Show when={props.onBack}>
          <button
            type="button"
            class="ol-btn"
            style={{ "margin-right": "auto" }}
            onClick={props.onBack}
          >
            {t("home.crypto.back")}
          </button>
        </Show>
        <button type="button" class="ol-btn" onClick={props.onClose}>
          {t("home.promo.close")}
        </button>
      </div>
    </>
  )
}

export const CryptoAddressModal: Component<{
  target: CryptoVerifyTarget | null
  onClose: () => void
}> = (props) => (
  <ModernDialog
    open={Boolean(props.target)}
    onClose={props.onClose}
    class="ol-dialog--crypto"
    labelledBy="ol-crypto-modal-title"
  >
    <Show when={props.target}>
      {(target) => (
        <CryptoAddressVerifyView target={target()} onClose={props.onClose} />
      )}
    </Show>
  </ModernDialog>
)

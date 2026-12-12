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
  IBell,
  ICheck,
  IClose,
  IRefresh,
  IShieldCheck,
  IShieldLock,
  IVolume,
} from "~/components/icons-tb"
import { useT } from "~/hooks"
import {
  type ActiveClipboardGuardHandle,
  type ClipboardMonitorStatus,
  type CryptoAddressInfo,
  getTamperNotificationPermission,
  notifyTamperAlert,
  requestTamperNotificationPermission,
  secureCopyCryptoAddress,
  startActiveClipboardGuard,
  unlockAlertAudio,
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
  const [monitorStatus, setMonitorStatus] =
    createSignal<ClipboardMonitorStatus>("idle")
  const [checkCount, setCheckCount] = createSignal(0)
  const [notifPerm, setNotifPerm] = createSignal<
    NotificationPermission | "unsupported"
  >(getTamperNotificationPermission())
  const [tamperState, setTamperState] = createSignal<{
    reason: "dom" | "clipboard" | "paste"
    actual?: string
  } | null>(null)

  let copyTimer: number | undefined
  let guardHandle: ActiveClipboardGuardHandle | null = null
  let addrCodeRef: HTMLElement | undefined
  let lastPasteAlertVal: string | null = null

  const info = () => props.target.info

  const stopGuard = () => {
    guardHandle?.stop()
    guardHandle = null
  }

  onCleanup(() => {
    stopGuard()
    if (copyTimer) window.clearTimeout(copyTimer)
  })

  const fireTamperNotification = (actual?: string) => {
    const bodyActual =
      actual && actual.length > 0
        ? actual.slice(0, 80)
        : t("home.crypto.empty_or_changed")
    notifyTamperAlert({
      title: t("home.crypto.notif_tamper_title"),
      body: t("home.crypto.notif_tamper_body", {
        network: info().network,
        fp: info().fingerprint,
        actual: bodyActual,
      }),
    })
  }

  createEffect(
    on(
      () => props.target,
      (target) => {
        stopGuard()
        lastPasteAlertVal = null
        setCopied(false)
        setPastedInput("")
        setQrFailed(false)
        setCheckCount(0)
        setMonitorStatus(target.tamperReason ? "tampered" : "idle")
        setNotifPerm(getTamperNotificationPermission())
        setTamperState(
          target.tamperReason
            ? { reason: target.tamperReason, actual: target.tamperedActual }
            : null,
        )

        if (target.tamperReason) {
          fireTamperNotification(target.tamperedActual)
        }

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

  createEffect(() => {
    const val = pastedInput()
    const status = pasteResult().status
    if (
      (status === "mismatch" || status === "invisible_chars") &&
      val !== lastPasteAlertVal
    ) {
      lastPasteAlertVal = val
      unlockAlertAudio()
      fireTamperNotification(val.trim())
    }
  })

  const launchActiveGuard = (canonicalAddr: string) => {
    stopGuard()
    setCheckCount(0)
    guardHandle = startActiveClipboardGuard(canonicalAddr, {
      onStatus: (status, checks) => {
        setMonitorStatus(status)
        setCheckCount(checks)
      },
      onTamper: (actual) => {
        setCopied(false)
        setTamperState({ reason: "clipboard", actual })
        fireTamperNotification(actual)
      },
    })
  }

  const handleGuardedCopy = async () => {
    const targetAddr = info().address
    unlockAlertAudio()

    const domText = addrCodeRef?.textContent ?? undefined
    const res = await secureCopyCryptoAddress(targetAddr, { domText })

    if (res.domTampered || res.tampered) {
      setCopied(false)
      setMonitorStatus("tampered")
      setTamperState({
        reason: "dom",
        actual: res.tamperedActual,
      })
      fireTamperNotification(res.tamperedActual)
      return
    }

    if (res.ok) {
      setTamperState((prev) => (prev?.reason === "clipboard" ? null : prev))
      setCopied(true)
      if (copyTimer) window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => setCopied(false), 4500)

      launchActiveGuard(targetAddr)

      if (getTamperNotificationPermission() === "default") {
        void requestTamperNotificationPermission().then((perm) =>
          setNotifPerm(perm),
        )
      }
    }
  }

  const handleEnableNotifications = () => {
    unlockAlertAudio()
    void requestTamperNotificationPermission().then((perm) =>
      setNotifPerm(perm),
    )
  }

  const handleManualStopGuard = () => {
    stopGuard()
    if (monitorStatus() !== "tampered") {
      setMonitorStatus("idle")
    }
  }

  const monitorLabel = () => {
    switch (monitorStatus()) {
      case "monitoring":
        return t("home.crypto.guard_monitoring", { count: checkCount() })
      case "paused_blur":
        return t("home.crypto.guard_paused_blur", { count: checkCount() })
      case "permission_denied":
        return t("home.crypto.guard_permission_denied")
      case "unsupported":
        return t("home.crypto.guard_unsupported")
      case "tampered":
        return t("home.crypto.guard_tampered")
      default:
        return t("home.crypto.guard_idle")
    }
  }

  const notifLabel = () => {
    switch (notifPerm()) {
      case "granted":
        return t("home.crypto.notif_granted")
      case "denied":
        return t("home.crypto.notif_denied")
      case "unsupported":
        return t("home.crypto.notif_unsupported")
      default:
        return t("home.crypto.notif_default")
    }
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
                <Show when={tamper().actual !== undefined}>
                  <div class="ol-crypto-alert__observed">
                    {t("home.crypto.observed_value")}{" "}
                    <code>
                      {tamper().actual || t("home.crypto.empty_or_changed")}
                    </code>
                  </div>
                </Show>
              </div>
            </div>
          )}
        </Show>

        <div class="ol-crypto-verify__box">
          <div class="ol-crypto-verify__box-head">
            <span class="ol-crypto-verify__label">
              {t("home.crypto.official_address", { network: info().network })}
            </span>
          </div>
          <code
            ref={(el) => (addrCodeRef = el)}
            class="ol-crypto-verify__addr"
            onCopy={(e) => e.preventDefault()}
          >
            <span class="ol-crypto-addr__hl">{info().head}</span>
            <span class="ol-crypto-addr__mid">{info().mid}</span>
            <span class="ol-crypto-addr__hl">{info().tail}</span>
          </code>
          <button
            type="button"
            class="ol-btn ol-btn--block ol-crypto-verify__copy-btn"
            classList={{ "ol-btn--primary": !copied() }}
            data-copied={copied()}
            onClick={handleGuardedCopy}
          >
            {copied() ? <ICheck size={15} /> : <IShieldLock size={15} />}
            <span>
              {copied()
                ? t("home.crypto.copied_short", { fp: info().fingerprint })
                : t("home.crypto.guarded_copy_btn")}
            </span>
          </button>
        </div>

        <div
          class="ol-crypto-guard"
          data-status={monitorStatus()}
          aria-live="polite"
        >
          <div class="ol-crypto-guard__top">
            <div class="ol-crypto-guard__status">
              <span class="ol-crypto-guard__dot" aria-hidden="true" />
              <span class="ol-crypto-guard__text">{monitorLabel()}</span>
            </div>
            <div class="ol-crypto-guard__actions">
              <Show
                when={
                  monitorStatus() === "monitoring" ||
                  monitorStatus() === "paused_blur"
                }
              >
                <button
                  type="button"
                  class="ol-btn ol-btn--sm"
                  onClick={() => void guardHandle?.recheckNow()}
                >
                  <IRefresh size={13} />
                  <span>{t("home.crypto.recheck_now")}</span>
                </button>
                <button
                  type="button"
                  class="ol-btn ol-btn--sm"
                  onClick={handleManualStopGuard}
                >
                  <span>{t("home.crypto.stop_guard")}</span>
                </button>
              </Show>
              <Show when={monitorStatus() === "permission_denied"}>
                <button
                  type="button"
                  class="ol-btn ol-btn--sm"
                  onClick={() => launchActiveGuard(info().address)}
                >
                  <IRefresh size={13} />
                  <span>{t("home.crypto.retry_permission")}</span>
                </button>
              </Show>
            </div>
          </div>

          <div class="ol-crypto-guard__channels">
            <span class="ol-crypto-guard__chan" data-ready="true">
              <IVolume size={13} />
              <span>{t("home.crypto.sound_ready")}</span>
            </span>
            <span
              class="ol-crypto-guard__chan"
              data-ready={notifPerm() === "granted"}
            >
              <IBell size={13} />
              <span>{notifLabel()}</span>
              <Show when={notifPerm() === "default"}>
                <button
                  type="button"
                  class="ol-link-btn ol-crypto-guard__enable-notif"
                  onClick={handleEnableNotifications}
                >
                  {t("home.crypto.enable_notif")}
                </button>
              </Show>
            </span>
          </div>
        </div>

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

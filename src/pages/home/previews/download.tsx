import {
  Button,
  ButtonGroup,
  HStack,
  IconButton,
  Image,
  Popover,
  PopoverArrow,
  PopoverBody,
  PopoverContent,
  PopoverTrigger,
} from "@hope-ui/solid"
import { useCopyLink, useLink, useT } from "~/hooks"
import { objStore } from "~/store"
import { triggerTransferItBrowserDownload } from "~/utils"
import { FileInfo } from "./info"
import { OpenWith } from "../file/open-with"
import { createSignal, Show } from "solid-js"
import { BsQrCode } from "solid-icons/bs"
import QRCode from "qrcode"

export const Download = (props: { openWith?: boolean }) => {
  const t = useT()
  const { copyCurrentRawLink } = useCopyLink()
  const { currentObjLink } = useLink()
  const [qrUrl, setQrUrl] = createSignal("")
  QRCode.toDataURL(currentObjLink(), {
    type: "image/jpeg",
    scale: 2,
  }).then((url) => setQrUrl(url))
  const [pinned, setPinned] = createSignal(false)
  const [hover, setHover] = createSignal(false)
  const [downloading, setDownloading] = createSignal(false)
  return (
    <FileInfo>
      <HStack spacing="$2">
        <ButtonGroup colorScheme="accent" attached>
          <Button onClick={() => copyCurrentRawLink(true)}>
            {t("home.toolbar.copy_link")}
          </Button>
          <Popover opened={pinned() || hover()} motionPreset="none">
            <PopoverTrigger
              as={IconButton}
              icon={<BsQrCode />}
              aria-label="QRCode"
              onClick={() => {
                setPinned(!pinned())
              }}
              onMouseOver={() => setHover(true)}
              onMouseOut={() => setHover(false)}
            />
            <PopoverContent width="fit-content">
              <PopoverArrow />
              <PopoverBody>
                <Image
                  maxWidth="300px"
                  src={qrUrl()}
                  alt="QR Code of download link"
                  objectFit="cover"
                />
              </PopoverBody>
            </PopoverContent>
          </Popover>
        </ButtonGroup>
        <Show
          when={objStore.client_offload?.provider === "transferit"}
          fallback={
            <Button as="a" href={objStore.raw_url} target="_blank">
              {t("home.preview.download")}
            </Button>
          }
        >
          <Button
            loading={downloading()}
            disabled={downloading()}
            onClick={async () => {
              const offload = objStore.client_offload
              if (!offload || downloading()) return
              setDownloading(true)
              try {
                await triggerTransferItBrowserDownload(
                  offload,
                  objStore.raw_url,
                )
              } finally {
                setDownloading(false)
              }
            }}
          >
            {t("home.preview.download")}
          </Button>
        </Show>
      </HStack>
      <Show when={props.openWith}>
        <OpenWith />
      </Show>
    </FileInfo>
  )
}

export default Download

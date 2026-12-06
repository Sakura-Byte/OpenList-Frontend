import { currentLang } from "~/app/i18n"
import { useT } from "~/hooks"
import en from "~/lang/en/jmcomic.json"
import zh from "./jmcomic_zh.json"

export const useJMTranslation = () => {
  const t = useT()
  return (key: string): string => {
    if (String(currentLang()).toLowerCase().startsWith("zh") && key in zh) {
      return zh[key as keyof typeof zh]
    }
    const translated = t(`jmcomic.${key}`)
    if (translated && translated !== `jmcomic.${key}`) {
      return translated
    }
    return en[key as keyof typeof en] ?? key
  }
}

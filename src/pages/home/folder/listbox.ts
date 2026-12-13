import { createSignal } from "solid-js"

/*
 * "Scroll the file list in its own box" (目录独立滚动).
 *
 * Long folders push the readme, sponsor card and bottom ads thousands of
 * pixels down. With this on, the list (any layout) sits in a box with a
 * capped height and its own scrollbar; short folders look unchanged because
 * only max-height is set. Phones never get a nested scroller: they show the
 * first PHONE_LIMIT rows plus a "show all" button instead.
 */

const STORAGE_KEY = "ol_list_contained"
export const PHONE_LIMIT = 20

const readStored = () => {
  try {
    return localStorage.getItem(STORAGE_KEY) !== "0"
  } catch {
    return true
  }
}

const [contained, setContainedSignal] = createSignal(readStored())
export { contained }
export const setContained = (value: boolean) => {
  setContainedSignal(value)
  try {
    localStorage.setItem(STORAGE_KEY, value ? "1" : "0")
  } catch {
    /* preference only lives for this page view */
  }
}

const narrowQuery =
  typeof window !== "undefined" ? window.matchMedia("(max-width: 720px)") : null
const [narrow, setNarrow] = createSignal(narrowQuery?.matches ?? false)
narrowQuery?.addEventListener("change", (e) => setNarrow(e.matches))
export { narrow }

/** The capped, independently scrolling box is in use (desktop only). */
export const boxActive = () => contained() && !narrow()

/** Phones: list is cut to PHONE_LIMIT rows until the user asks for all. */
const [showAll, setShowAll] = createSignal(false)
export { showAll, setShowAll }
export const phoneCutActive = () => contained() && narrow() && !showAll()

const [listBoxEl, setListBoxEl] = createSignal<HTMLDivElement>()
export { listBoxEl, setListBoxEl }

/** What a key press in the reply box does. Pure, so every case is tested in Node. */

export interface KeyLike {
  key: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

/**
 * - `send`: Enter (also Cmd+Enter / Ctrl+Enter). The caller prevents the newline and sends, unless
 *   the text is empty or only whitespace.
 * - `newline`: Shift+Enter, left to the browser so it inserts a line break.
 * - `ignore`: everything else, and any Enter that confirms or is part of an IME composition.
 *
 * `composing` is the box's own flag from compositionstart/compositionend: some engines report the
 * Enter that ends a composition with `isComposing` false, and Chromium marks it with keyCode 229.
 */
export function replyKeyAction(event: KeyLike, composing = false): 'send' | 'newline' | 'ignore' {
  if (event.key !== 'Enter') return 'ignore'
  if (composing || event.isComposing === true || event.keyCode === 229) return 'ignore'
  if (event.shiftKey) return 'newline'
  if (event.altKey) return 'ignore'
  return 'send'
}

/** The one-line title of a new note: Enter saves it, outside a composition. */
export function titleKeyAction(event: KeyLike, composing = false): 'save' | 'ignore' {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey) return 'ignore'
  if (composing || event.isComposing === true || event.keyCode === 229) return 'ignore'
  return 'save'
}

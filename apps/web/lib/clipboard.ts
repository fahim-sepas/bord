/**
 * Copy text to the clipboard.
 *
 * Uses the async Clipboard API when the browser exposes it, then falls back to
 * a hidden textarea + `document.execCommand("copy")` for contexts where it is
 * unavailable or rejected: non-HTTPS origins (plain HTTP self-hosted bord),
 * older browsers, or denied permissions. Never throws: resolves `false` when
 * both methods fail so callers can toast an error.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to the execCommand fallback.
    }
  }

  if (typeof document === "undefined") return false

  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.top = "0"
  textarea.style.left = "-9999px"
  textarea.style.opacity = "0"
  textarea.style.pointerEvents = "none"

  try {
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

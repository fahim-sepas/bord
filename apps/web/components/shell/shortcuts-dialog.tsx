"use client"

import { KeyboardIcon } from "@phosphor-icons/react"
import { shortcuts } from "@ui-sdk/react/shortcuts"
import * as React from "react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const active = React.useMemo(() => {
    if (!open) return []
    const seen = new Set<string>()
    return shortcuts.list().filter((entry) => {
      if (!entry.description) return false
      const key = `${entry.hint}:${entry.description}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [open])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyboardIcon className="size-4 text-muted-foreground" aria-hidden />
            Keyboard shortcuts
          </DialogTitle>
          <DialogDescription>
            Shortcuts active on this screen. Press <Kbd>?</Kbd> anytime to toggle.
          </DialogDescription>
        </DialogHeader>
        <ul className="grid max-h-80 gap-1.5 overflow-y-auto py-1 text-xs">
          {active.map((entry) => (
            <li
              key={`${entry.keys}-${entry.description}`}
              className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 odd:bg-muted/35"
            >
              <span className="text-foreground">{entry.description}</span>
              <Kbd className="shrink-0 font-mono">{entry.hint}</Kbd>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  )
}

"use client"

import { createAgent, registerTools } from "@ui-sdk/react/agent"
import * as React from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

type PendingConfirm = {
  message: string
  resolve: (approved: boolean) => void
}

/**
 * Exposes bord's ui-sdk controls to WebMCP browser agents via `createAgent` +
 * `registerTools`, gating any `data-agent-confirm` action behind a human prompt.
 */
export function AgentBridge() {
  const [pending, setPending] = React.useState<PendingConfirm | null>(null)
  // FIFO: concurrent askHuman calls wait their turn instead of overwriting each other.
  const queueRef = React.useRef<PendingConfirm[]>([])

  const present = React.useCallback(() => {
    setPending(queueRef.current[0] ?? null)
  }, [])

  React.useEffect(() => {
    const askHuman = (message: string, signal?: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
          resolve(false)
          return
        }
        const entry: PendingConfirm = { message, resolve }
        queueRef.current.push(entry)
        present()
        signal?.addEventListener(
          "abort",
          () => {
            const index = queueRef.current.indexOf(entry)
            if (index === -1) return
            queueRef.current.splice(index, 1)
            present()
            resolve(false)
          },
          { once: true }
        )
      })

    const agent = createAgent({
      allow: (step, { signal }) => (step.confirm ? askHuman(step.confirm, signal) : true),
    })

    const unregister = registerTools(agent, { allow: () => true })
    return () => {
      unregister()
      const queued = queueRef.current
      queueRef.current = []
      for (const entry of queued) entry.resolve(false)
    }
  }, [present])

  const finish = (approved: boolean) => {
    const [current] = queueRef.current.splice(0, 1)
    present()
    current?.resolve(approved)
  }

  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open && queueRef.current.length > 0) finish(false)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Allow browser agent action?</AlertDialogTitle>
          <AlertDialogDescription>
            {pending?.message ?? "An agent requested a protected action in bord."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => finish(false)}>Deny</AlertDialogCancel>
          <AlertDialogAction onClick={() => finish(true)}>Allow once</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

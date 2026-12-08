"use client"

import {
  Resizable as UiResizable,
  ResizableHandle as UiResizableHandle,
  ResizablePanel as UiResizablePanel,
} from "@ui-sdk/react/resizable"
import { cn } from "cn"
import * as React from "react"

function Resizable({ className, ...props }: React.ComponentProps<typeof UiResizable>) {
  return <UiResizable className={cn("flex min-h-0 min-w-0 flex-1", className)} {...props} />
}

function ResizablePanel({ className, ...props }: React.ComponentProps<typeof UiResizablePanel>) {
  return (
    <UiResizablePanel
      className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden", className)}
      {...props}
    />
  )
}

function ResizableHandle({
  className,
  withGrip = true,
  ...props
}: React.ComponentProps<typeof UiResizableHandle> & { withGrip?: boolean }) {
  return (
    <UiResizableHandle
      className={cn(
        "group relative flex shrink-0 items-center justify-center bg-border transition-colors outline-none",
        "data-[orientation=horizontal]:w-px data-[orientation=vertical]:h-px",
        "hover:bg-ring data-dragging:bg-ring data-hovering:bg-ring focus-visible:bg-ring focus-visible:ring-2 focus-visible:ring-ring/40",
        className
      )}
      {...props}
    >
      {withGrip ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none rounded-full bg-border transition-colors group-hover:bg-ring group-data-dragging:bg-ring",
            "group-data-[orientation=horizontal]:h-7 group-data-[orientation=horizontal]:w-1",
            "group-data-[orientation=vertical]:h-1 group-data-[orientation=vertical]:w-7"
          )}
        />
      ) : null}
    </UiResizableHandle>
  )
}

export { Resizable, ResizableHandle, ResizablePanel }

"use client"

import {
  Toolbar as UiToolbar,
  ToolbarButton as UiToolbarButton,
  ToolbarGroup as UiToolbarGroup,
  ToolbarSeparator as UiToolbarSeparator,
} from "@ui-sdk/react/toolbar"
import { cn } from "cn"
import * as React from "react"

function Toolbar({ className, ...props }: React.ComponentProps<typeof UiToolbar>) {
  return (
    <UiToolbar
      className={cn(
        "inline-flex items-center gap-1 rounded-xl border bg-popover/95 p-1.5 text-xs text-popover-foreground shadow-lg ring-1 ring-foreground/10 backdrop-blur",
        className
      )}
      {...props}
    />
  )
}

function ToolbarButton({
  className,
  ...props
}: React.ComponentProps<typeof UiToolbarButton>) {
  return (
    <UiToolbarButton
      className={cn(
        "inline-flex h-7 cursor-default items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap text-foreground transition-colors outline-none select-none",
        "hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
        "data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0",
        className
      )}
      {...props}
    />
  )
}

function ToolbarGroup({ className, ...props }: React.ComponentProps<typeof UiToolbarGroup>) {
  return <UiToolbarGroup className={cn("inline-flex items-center gap-1", className)} {...props} />
}

function ToolbarSeparator({
  className,
  ...props
}: React.ComponentProps<typeof UiToolbarSeparator>) {
  return (
    <UiToolbarSeparator
      className={cn(
        "mx-0.5 shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-4 data-[orientation=vertical]:w-px",
        className
      )}
      {...props}
    />
  )
}

export { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator }

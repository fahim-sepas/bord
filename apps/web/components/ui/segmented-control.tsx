"use client"

import {
  SegmentedControl as UiSegmentedControl,
  SegmentedControlIndicator as UiSegmentedControlIndicator,
  SegmentedControlItem as UiSegmentedControlItem,
} from "@ui-sdk/react/segmented-control"
import { cn } from "cn"
import * as React from "react"

function SegmentedControl({
  className,
  ...props
}: React.ComponentProps<typeof UiSegmentedControl>) {
  return (
    <UiSegmentedControl
      className={cn(
        "relative isolate inline-flex items-center rounded-lg bg-muted p-0.5 text-xs",
        className
      )}
      {...props}
    />
  )
}

function SegmentedControlIndicator({
  className,
  ...props
}: React.ComponentProps<typeof UiSegmentedControlIndicator>) {
  return (
    <UiSegmentedControlIndicator
      className={cn(
        "pointer-events-none absolute -z-10 rounded-md bg-background shadow-xs ring-1 ring-border/70 transition-[top,left,width,height] duration-200 ease-out motion-reduce:transition-none",
        "top-(--segmented-control-indicator-top) left-(--segmented-control-indicator-left) h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width)",
        "not-data-visible:hidden data-[activation-direction=none]:transition-none",
        className
      )}
      {...props}
    />
  )
}

function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof UiSegmentedControlItem>) {
  return (
    <UiSegmentedControlItem
      className={cn(
        "relative inline-flex h-6.5 cursor-default items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none select-none",
        "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
        "data-checked:text-foreground data-disabled:pointer-events-none data-disabled:opacity-50",
        "[&_svg]:size-3.5 [&_svg]:shrink-0",
        className
      )}
      {...props}
    />
  )
}

export { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem }

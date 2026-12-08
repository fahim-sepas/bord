"use client"

import {
  Meter as UiMeter,
  MeterIndicator as UiMeterIndicator,
  MeterLabel as UiMeterLabel,
  MeterTrack as UiMeterTrack,
  MeterValue as UiMeterValue,
} from "@ui-sdk/react/meter"
import { cn } from "cn"
import * as React from "react"

function Meter({ className, ...props }: React.ComponentProps<typeof UiMeter>) {
  return <UiMeter className={cn("flex flex-col gap-1", className)} {...props} />
}

function MeterLabel({ className, ...props }: React.ComponentProps<typeof UiMeterLabel>) {
  return <UiMeterLabel className={cn("text-xs font-medium text-foreground", className)} {...props} />
}

function MeterValue({ className, ...props }: React.ComponentProps<typeof UiMeterValue>) {
  return (
    <UiMeterValue
      className={cn("text-xs text-muted-foreground tabular-nums", className)}
      {...props}
    />
  )
}

function MeterTrack({ className, ...props }: React.ComponentProps<typeof UiMeterTrack>) {
  return (
    <UiMeterTrack
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
      {...props}
    />
  )
}

function MeterIndicator({ className, ...props }: React.ComponentProps<typeof UiMeterIndicator>) {
  return (
    <UiMeterIndicator
      className={cn("h-full rounded-full bg-primary transition-[width] duration-300", className)}
      {...props}
    />
  )
}

export { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue }

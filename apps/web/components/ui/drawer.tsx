"use client"

import {
  Drawer as UiDrawer,
  DrawerBackdrop as UiDrawerBackdrop,
  DrawerClose as UiDrawerClose,
  DrawerContent as UiDrawerContent,
  DrawerDescription as UiDrawerDescription,
  DrawerHandle as UiDrawerHandle,
  DrawerTitle as UiDrawerTitle,
  DrawerTrigger as UiDrawerTrigger,
} from "@ui-sdk/react/drawer"
import { cn } from "cn"
import * as React from "react"

function Drawer(props: React.ComponentProps<typeof UiDrawer>) {
  return <UiDrawer {...props} />
}

function DrawerTrigger(props: React.ComponentProps<typeof UiDrawerTrigger>) {
  return <UiDrawerTrigger {...props} />
}

function DrawerBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof UiDrawerBackdrop>) {
  return (
    <UiDrawerBackdrop
      className={cn("fixed inset-0 bg-black/25 backdrop-blur-[1px]", className)}
      {...props}
    />
  )
}

function DrawerContent({
  className,
  ...props
}: React.ComponentProps<typeof UiDrawerContent>) {
  return (
    <UiDrawerContent
      className={cn(
        "flex flex-col bg-background text-foreground shadow-2xl outline-none",
        "data-[side=right]:h-dvh data-[side=right]:w-full data-[side=right]:max-w-2xl data-[side=right]:border-l",
        "data-[side=left]:h-dvh data-[side=left]:w-full data-[side=left]:max-w-2xl data-[side=left]:border-r",
        "data-[side=bottom]:max-h-[90dvh] data-[side=bottom]:w-full data-[side=bottom]:rounded-t-2xl data-[side=bottom]:border-t",
        className
      )}
      {...props}
    />
  )
}

function DrawerHandle({
  className,
  ...props
}: React.ComponentProps<typeof UiDrawerHandle>) {
  return (
    <UiDrawerHandle
      className={cn(
        "group flex shrink-0 items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        className
      )}
      {...props}
    />
  )
}

function DrawerTitle({ className, ...props }: React.ComponentProps<typeof UiDrawerTitle>) {
  return <UiDrawerTitle className={cn("text-sm font-semibold", className)} {...props} />
}

function DrawerDescription({
  className,
  ...props
}: React.ComponentProps<typeof UiDrawerDescription>) {
  return <UiDrawerDescription className={cn("text-xs text-muted-foreground", className)} {...props} />
}

function DrawerClose(props: React.ComponentProps<typeof UiDrawerClose>) {
  return <UiDrawerClose {...props} />
}

export {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHandle,
  DrawerTitle,
  DrawerTrigger,
}

"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  FolderIcon,
  KeyIcon,
  UserCircleIcon,
  UsersIcon,
  WebhooksLogoIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"

import { Badge } from "@/components/ui/badge"

const links = [
  {
    href: "/settings/account",
    label: "Account",
    icon: UserCircleIcon,
    admin: false,
  },
  {
    href: "/settings/agent-keys",
    label: "Agent keys",
    icon: KeyIcon,
    admin: false,
  },
  {
    href: "/settings/projects",
    label: "Projects",
    icon: FolderIcon,
    admin: false,
  },
  {
    href: "/settings/people",
    label: "People",
    icon: UsersIcon,
    admin: true,
  },
  {
    href: "/settings/webhooks",
    label: "Webhooks",
    icon: WebhooksLogoIcon,
    admin: true,
  },
]

export function SettingsNav() {
  const pathname = usePathname()

  return (
    <nav
      aria-label="Settings"
      className="flex gap-1 overflow-x-auto md:flex-col"
    >
      {links.map(({ href, label, icon: Icon, admin }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`)
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:w-full",
              active && "bg-muted text-foreground"
            )}
          >
            <Icon className="size-3.5 shrink-0" />
            {label}
            {admin ? (
              <Badge variant="outline" className="ml-auto">
                Admin
              </Badge>
            ) : null}
          </Link>
        )
      })}
    </nav>
  )
}

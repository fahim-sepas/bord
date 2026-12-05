import * as React from "react"

/** The centered card every sign-in page uses: brand, title, then the form. */
export function AuthCard({
  title,
  description,
  children,
}: {
  title: string
  description?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="grid min-h-svh place-items-center bg-muted/30 p-4 sm:p-6">
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex flex-col gap-5">
          <header>
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className="grid size-7 place-items-center rounded-md bg-foreground text-sm font-semibold text-background"
              >
                b
              </span>
              <span className="text-sm font-semibold tracking-tight">bord</span>
            </div>
            <h1 className="mt-5 text-base font-semibold">{title}</h1>
            {description ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {description}
              </p>
            ) : null}
          </header>
          {children}
        </div>
      </div>
    </div>
  )
}

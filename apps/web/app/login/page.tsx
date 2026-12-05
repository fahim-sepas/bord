import { Suspense } from "react"

import { DevLogin } from "@/components/login/dev-login"

export const metadata = { title: "Sign in · bord" }

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <DevLogin />
    </Suspense>
  )
}

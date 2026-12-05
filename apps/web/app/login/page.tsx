import { Suspense } from "react"

import { Login } from "@/components/login/login"

export const metadata = { title: "Sign in · bord" }

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <Login />
    </Suspense>
  )
}

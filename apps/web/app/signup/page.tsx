import { Suspense } from "react"

import { SignUp } from "@/components/login/sign-up"

export const metadata = { title: "Create account · bord" }

export default function SignUpPage() {
  return (
    <Suspense fallback={null}>
      <SignUp />
    </Suspense>
  )
}

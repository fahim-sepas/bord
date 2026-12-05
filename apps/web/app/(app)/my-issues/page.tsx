import type { Metadata } from "next"
import { Suspense } from "react"

import { MyIssues } from "@/components/issues/pages"

export const metadata: Metadata = { title: "My issues · bord" }

export default function MyIssuesPage() {
  return (
    <Suspense fallback={null}>
      <MyIssues />
    </Suspense>
  )
}

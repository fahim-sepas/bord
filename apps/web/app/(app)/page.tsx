import { Suspense } from "react"

import { IssuesView } from "@/components/issues/issues-view"

export default function AllIssuesPage() {
  return (
    <Suspense fallback={null}>
      <IssuesView title="All issues" />
    </Suspense>
  )
}

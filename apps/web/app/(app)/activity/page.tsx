import type { Metadata } from "next"
import { Suspense } from "react"

import { ActivityView } from "@/components/activity/activity-view"

export const metadata: Metadata = { title: "Activity · bord" }

export default function ActivityPage() {
  return (
    <Suspense fallback={null}>
      <ActivityView />
    </Suspense>
  )
}

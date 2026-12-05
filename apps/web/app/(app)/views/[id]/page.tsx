import { Suspense } from "react"

import { SavedViewIssues } from "@/components/issues/pages"

export default async function SavedViewPage(props: PageProps<"/views/[id]">) {
  const { id } = await props.params
  return (
    <Suspense fallback={null}>
      <SavedViewIssues viewId={id} />
    </Suspense>
  )
}

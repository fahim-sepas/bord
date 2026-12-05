import { Suspense } from "react"

import { ProjectIssues } from "@/components/issues/pages"

export default async function ProjectPage(props: PageProps<"/projects/[key]">) {
  const { key } = await props.params
  return (
    <Suspense fallback={null}>
      <ProjectIssues projectKey={decodeURIComponent(key).toUpperCase()} />
    </Suspense>
  )
}

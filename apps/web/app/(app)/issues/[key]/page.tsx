import type { Metadata } from "next"

import { IssuePage } from "@/components/issue/issue-page"

export async function generateMetadata(props: PageProps<"/issues/[key]">): Promise<Metadata> {
  const { key } = await props.params
  return { title: `${decodeURIComponent(key).toUpperCase()} · bord` }
}

export default async function Page(props: PageProps<"/issues/[key]">) {
  const { key } = await props.params
  return <IssuePage key={key} issueKey={decodeURIComponent(key).toUpperCase()} />
}

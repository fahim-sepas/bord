"use client"

import type { AddRelation, Issue, RelationView } from "@bord/contracts"
import { PlusIcon, XIcon } from "@phosphor-icons/react"
import Link from "next/link"
import * as React from "react"

import { QueryError } from "@/components/common/not-available"
import { StateIcon } from "@/components/common/state-icon"
import { Button } from "@/components/ui/button"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { useAddRelation, useIssues, useRelations, useRemoveRelation } from "@/lib/queries"

const VIEW_LABEL: Record<RelationView, string> = {
  blocks: "Blocks",
  blocked_by: "Blocked by",
  relates_to: "Related to",
  duplicate_of: "Duplicate of",
  duplicated_by: "Duplicated by",
}

const ADD_TYPES: { value: AddRelation["type"]; label: string }[] = [
  { value: "blocks", label: "Blocks" },
  { value: "blocked_by", label: "Blocked by" },
  { value: "relates_to", label: "Related to" },
  { value: "duplicate_of", label: "Duplicate of" },
]

export function Relations({ issue }: { issue: Issue }) {
  const relations = useRelations(issue.key)
  const remove = useRemoveRelation(issue.key)

  if (relations.isError) return <QueryError error={relations.error} what="Relations" compact />
  const items = relations.data ?? []
  const grouped = Object.entries(
    items.reduce<Record<string, typeof items>>((acc, r) => {
      ;(acc[r.type] ??= []).push(r)
      return acc
    }, {})
  )

  return (
    <div className="flex flex-col gap-2">
      {grouped.map(([type, list]) => (
        <div key={type} className="flex flex-col gap-0.5">
          <p className="text-[0.6875rem] text-muted-foreground">{VIEW_LABEL[type as RelationView]}</p>
          <ul className="flex flex-col">
            {list.map((relation) => (
              <li key={relation.id} className="group/rel flex items-center gap-1.5 rounded-md px-1 py-0.5 text-xs hover:bg-muted/60">
                <StateIcon state={relation.issue.state} />
                <Link href={`/issues/${relation.issue.key}`} className="min-w-0 flex-1 truncate hover:underline">
                  <span className="font-mono text-muted-foreground">{relation.issue.key}</span>{" "}
                  {relation.issue.title}
                </Link>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="opacity-0 group-hover/rel:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                  aria-label={`Remove relation to ${relation.issue.key}`}
                  onClick={() =>
                    remove.mutate(relation.id, { onError: (e) => toast.error(errorMessage(e)) })
                  }
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {relations.isSuccess ? <AddRelationButton issue={issue} /> : null}
    </div>
  )
}

function AddRelationButton({ issue }: { issue: Issue }) {
  const [open, setOpen] = React.useState(false)
  const [type, setType] = React.useState<AddRelation["type"]>("relates_to")
  const add = useAddRelation(issue.key)
  const { data: issues = [] } = useIssues({})
  const options = issues
    .filter((i) => i.id !== issue.id)
    .map((i) => ({ value: i.key, label: `${i.key} ${i.title}` }))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="ghost" size="sm" className="w-fit text-muted-foreground" />}>
        <PlusIcon />
        Add relation
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 gap-2">
        <Select
          items={ADD_TYPES}
          value={type}
          onValueChange={(v) => v && setType(v as AddRelation["type"])}
        >
          <SelectTrigger className="w-full" aria-label="Relation type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ADD_TYPES.map((t) => (
              <SelectItem key={t.value} value={t.value}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Combobox
          items={options}
          onValueChange={(value) => {
            if (!value) return
            add.mutate(
              { type, issue: String(value) },
              {
                onSuccess: () => {
                  setOpen(false)
                  toast.success("Relation added")
                },
                onError: (e) => toast.error(errorMessage(e)),
              }
            )
          }}
        >
          <ComboboxInput placeholder="Find an issue…" aria-label="Issue" />
          <ComboboxContent>
            <ComboboxEmpty>No issues found.</ComboboxEmpty>
            <ComboboxList>
              {(item: { value: string; label: string }) => (
                <ComboboxItem key={item.value} value={item.value}>
                  {item.label}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </PopoverContent>
    </Popover>
  )
}

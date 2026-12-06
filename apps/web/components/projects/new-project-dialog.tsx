"use client"

import type { Project } from "@bord/contracts"
import { useRouter } from "next/navigation"
import * as React from "react"

import { errorMessage } from "@/lib/api"
import { useCreateProject } from "@/lib/queries"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"

const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/

export function NewProjectDialog({
  open,
  onOpenChange,
  navigateOnCreate = true,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  navigateOnCreate?: boolean
  onCreated?: (project: Project) => void
}) {
  const router = useRouter()
  const create = useCreateProject()
  const formId = React.useId()

  const [key, setKey] = React.useState("")
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [approvalGate, setApprovalGate] = React.useState(false)
  const [submitted, setSubmitted] = React.useState(false)

  const [seenOpen, setSeenOpen] = React.useState(open)
  if (open !== seenOpen) {
    setSeenOpen(open)
    if (open) {
      setKey("")
      setName("")
      setDescription("")
      setApprovalGate(false)
      setSubmitted(false)
    }
  }

  const keyError = !key
    ? submitted
      ? "A key is required."
      : null
    : !PROJECT_KEY_PATTERN.test(key)
      ? "Use 2-10 uppercase letters or digits, starting with a letter."
      : null
  const nameError = submitted && !name.trim() ? "A name is required." : null

  function handleOpenChange(next: boolean) {
    if (!next) setSubmitted(false)
    onOpenChange(next)
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!PROJECT_KEY_PATTERN.test(key) || !name.trim()) return
    create.mutate(
      {
        key,
        name: name.trim(),
        description: description.trim(),
        requireAgentTaskApproval: approvalGate,
      },
      {
        onSuccess: (project) => {
          toast.success(`Created ${project.key}`)
          onCreated?.(project)
          handleOpenChange(false)
          if (navigateOnCreate) router.push(`/projects/${project.key}`)
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            A project groups issues and gets its own board. Its key is permanent
            and prefixes every issue (<span className="font-mono">KEY-123</span>
            ).
          </DialogDescription>
        </DialogHeader>
        <form id={formId} onSubmit={handleSubmit}>
          <FieldGroup>
            <Field data-invalid={Boolean(keyError)}>
              <FieldLabel htmlFor={`${formId}-key`}>Key</FieldLabel>
              <Input
                id={`${formId}-key`}
                value={key}
                onChange={(event) => setKey(event.target.value.toUpperCase())}
                placeholder="API"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={10}
                aria-invalid={Boolean(keyError)}
                aria-describedby={`${formId}-key-hint`}
                autoFocus
              />
              <FieldDescription id={`${formId}-key-hint`}>
                2-10 uppercase letters or digits, starting with a letter. This
                can&apos;t be changed later.
              </FieldDescription>
              {keyError ? <FieldError>{keyError}</FieldError> : null}
            </Field>
            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel htmlFor={`${formId}-name`}>Name</FieldLabel>
              <Input
                id={`${formId}-name`}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="API"
                autoComplete="off"
                aria-invalid={Boolean(nameError)}
              />
              {nameError ? <FieldError>{nameError}</FieldError> : null}
            </Field>
            <Field>
              <FieldLabel htmlFor={`${formId}-description`}>
                Description
              </FieldLabel>
              <Textarea
                id={`${formId}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What this project is for"
                rows={3}
              />
            </Field>
            <Field orientation="horizontal">
              <div className="flex flex-1 flex-col gap-0.5">
                <FieldLabel htmlFor={`${formId}-approval`}>
                  Approval gate
                </FieldLabel>
                <FieldDescription>
                  Agent-created tasks wait for a person to approve them.
                </FieldDescription>
              </div>
              <Switch
                id={`${formId}-approval`}
                checked={approvalGate}
                onCheckedChange={setApprovalGate}
                aria-label="Require approval for agent-created tasks"
              />
            </Field>
          </FieldGroup>
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={create.isPending}>
            Create project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

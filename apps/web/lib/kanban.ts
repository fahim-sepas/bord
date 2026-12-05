import {
  createChange,
  createRovingFocus,
  createTransfer,
  definePrimitive,
  spatialMove,
  type TransferDraft,
  type TransferLists,
  type TransferReason,
} from "@ui-sdk/core"

type KanbanState = {
  lists: TransferLists
  focused: string | null
  moving: TransferDraft | null
}

export type KanbanMove = {
  reason: TransferReason
  key: string
  from: string
  to: string
  index: number
}

type KanbanOptions = {
  lists?: TransferLists
  onListsChange?: (lists: TransferLists, details: KanbanMove) => void
  order?: string[]
  itemLabel?: (key: string) => string | undefined
  listLabel?: (list: string) => string | undefined
  onOpen?: (key: string) => void
}

/**
 * Cards across columns: drag with a pointer, or focus a card, Space to pick it
 * up, arrows to carry it, Space to drop. `o` opens the focused card.
 */
export const kanban = definePrimitive({
  name: "kanban",
  options: {
    lists: "value",
    onListsChange: "callback",
    order: "value",
    itemLabel: "value",
    listLabel: "value",
    onOpen: "callback",
  },
  controlled: ["lists"],
  state: (options: KanbanOptions): KanbanState => ({
    lists: options.lists ?? {},
    focused: null,
    moving: null,
  }),
  sync: (options) => (options.lists === undefined ? {} : { lists: options.lists }),
  api: (context) => {
    const change = createChange(context)
    return {
      roving: createRovingFocus<KanbanState, { value: string }>(context, {
        slot: "item",
        key: "focused",
        move: spatialMove(),
      }),
      transfer: createTransfer<KanbanState>(context, {
        key: "lists",
        draft: "moving",
        set: (value, details) => change("lists", value, details),
        order: () => context.options().order ?? Object.keys(context.store.get().lists),
        label: (key) => context.options().itemLabel?.(key),
        listLabel: (list) => context.options().listLabel?.(list),
      }),
      open: (key: string) => context.options().onOpen?.(key),
    }
  },
  slots: (slot) => ({
    root: slot<object, { lists: TransferLists }>({
      state: (state, { api }) => ({ lists: api.transfer.lists(state) }),
    }),
    list: slot<{ value: string }>({
      props: { value: "string" },
      attrs: () => ({ role: "listbox" }),
      bind: (el, { api, key }) => api.transfer.bindList(el, key),
    }),
    item: slot<{ value: string }, { moving: boolean; dragging: boolean }>({
      props: { value: "string" },
      state: (state, part) => ({
        moving: part.api.transfer.moving(state, part.key),
        dragging: part.api.transfer.dragging(state, part.key),
      }),
      attrs: (state, part) => ({
        role: "option",
        "aria-selected": String(part.api.transfer.moving(state, part.key)),
        tabindex: part.api.roving.tabIndex(state, part),
        "data-dragging": part.api.transfer.dragging(state, part.key) ? "" : undefined,
        "data-moving": part.api.transfer.moving(state, part.key) ? "" : undefined,
        style: "touch-action:none;user-select:none",
      }),
      on: {
        keydown: (event, { el, api, key }) => {
          if (
            event.key === "o" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !el?.hasAttribute("data-moving")
          ) {
            event.preventDefault()
            api.open(key)
            return
          }
          if (!api.transfer.keydown(event, key)) api.roving.keydown(event, el!)
        },
        pointerdown: (event, { api, key }) => api.transfer.pointerdown(event, key),
      },
      bind: (el, part) => {
        const cleanups = [
          part.api.roving.bind(el, part),
          part.api.transfer.bindItem(el, part.key),
        ]
        return () => cleanups.forEach((cleanup) => cleanup())
      },
    }),
  }),
})

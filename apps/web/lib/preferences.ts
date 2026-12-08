import { createLocalStorage, createPreference } from "@ui-sdk/core"

export type UiDensity = "comfortable" | "compact"

export const densityPreference = createPreference({
  values: ["comfortable", "compact"] as const,
  defaultValue: "comfortable",
  attribute: "data-density",
  global: true,
  storage: createLocalStorage("bord.density"),
})

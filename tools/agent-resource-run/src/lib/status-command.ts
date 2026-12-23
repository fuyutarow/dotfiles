import { command } from "cleye";

/** Cleye retains excess operands even for a command with an empty parameter schema. */
export function statusHasOperands(parsed: { _: unknown[] }): boolean {
  return parsed._.length > 0;
}

export const statusCommand = command({
  name: "status",
  parameters: [],
  strictFlags: true,

  help: {
    description:
      "Read flock slot holders and GPU owner state without changing state.",
  },
});

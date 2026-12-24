// repo-path/exists: `join(REPO_ROOT, "a/b.ts")` names a file or folder of this checkout. A folder moved under config/ left
// tests that read nothing (2026-12-23: zsh/zshrc, config/node_modules), and no type or test said so.
// A path that is meant to be absent, or is made at run time, is written `${REPO_ROOT}/…`.
import { existsNow } from "@dotfiles/shared/src/files.ts";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { z } from "@dotfiles/shared/src/zod.ts";

const Call = z.object({ arguments: z.array(z.unknown()) });
const Text = z.object({ type: z.literal("Literal"), value: z.string() });

type Context = {
  report: (finding: {
    node: unknown;
    messageId: string;
    data: Record<string, string>;
  }) => void;
};

const exists = {
  meta: {
    type: "problem",
    messages: {
      absent:
        "{{path}} is not in this checkout: name the file where it is now. For a path that is meant to be absent, or made at run time, write `${REPO_ROOT}/…`.",
    },
  },
  create: (context: Context) => ({
    "CallExpression[callee.name='join'][arguments.0.name='REPO_ROOT']": (
      node: unknown,
    ) => {
      const parts: string[] = [];
      for (const argument of Call.safeParse(node).data?.arguments.slice(1) ??
        []) {
        const text = Text.safeParse(argument);
        if (!text.success) break;
        parts.push(text.data.value);
      }
      const path = join(...parts);
      if (!existsNow(join(REPO_ROOT, path)))
        context.report({ node, messageId: "absent", data: { path } });
    },
  }),
};

export default { meta: { name: "repo-path" }, rules: { exists } };

import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { $ } from "bun";
import { access } from "node:fs/promises";
import { consola } from "consola";

// zsh syntax gate: `zsh -n` parse-only on boot-critical zsh config (MUST use the zsh binary,
// never bash -n).
const files = [
  "config/zsh/aliases.zsh",
  "config/zsh/mac.zsh",
  "config/zsh/wsl.zsh",
  "config/zsh/zshrc",
  "config/zsh/zshenv",
  "config/zsh/zprofile.mac",
  "config/zsh/zprofile.wsl",
];

for await (const fragment of new Bun.Glob("tools/*/*.zsh").scan({
  cwd: REPO_ROOT,
}))
  files.push(fragment);

let rc = 0;
for (const f of files) {
  if (
    !(await access(f).then(
      () => true,
      () => false,
    ))
  )
    continue;
  const res = await $`zsh -n ${f}`.nothrow();
  if (res.exitCode === 0) {
    consola.success(`✅ ${f}`);
  } else {
    consola.error(`❌ ${f}`);
    rc = 1;
  }
}
process.exitCode = rc;

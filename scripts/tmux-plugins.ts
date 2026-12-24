import { $ } from "bun";
import { exists } from "@dotfiles/shared/src/files.ts";

// Install tmux plugins via TPM (non-interactive; run after link-dots).
const tpmDir = `${process.env["HOME"]}/.tmux/plugins/tpm`;
const gitDir = `${tpmDir}/.git`;
if (!(await exists(gitDir))) {
  await $`git clone --depth 1 https://github.com/tmux-plugins/tpm ${tpmDir}`;
}
await $`${tpmDir}/bin/install_plugins`;

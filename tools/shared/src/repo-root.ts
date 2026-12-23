import { resolve } from "node:path";

/** The dotfiles checkout this file belongs to. The one place that climbs: every other path starts here. */
export const REPO_ROOT = resolve(import.meta.dir, "../../..");

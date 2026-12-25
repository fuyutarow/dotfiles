# Repository setup

Two patterns that the shared presets do not hold. A repository commits the copied source and calls only its own files.

## jj-first setup

Make `setup:jj` the first dependency of the repository's `setup` aggregate. Its helper belongs
at `tools/setup-jj.ts` and runs through a pinned runtime:

```toml
[tasks.setup]
alias = "i"
depends = ["setup:jj", "setup:tools", "setup:language"]

[tasks."setup:jj"]
hide = true
description = "Initialize colocated jj and track alpha@origin; safe to repeat"
run = "bun --no-env-file tools/setup-jj.ts"

[tasks."setup:tools"]
depends = ["setup:jj"]

[tasks."setup:language"]
depends = ["setup:jj"]
```

Array order alone does not serialize mise dependencies. Make every other setup branch depend on
`setup:jj` (directly or through a predecessor) so no install starts before jj initialization.
The copied helper must be safe to repeat. Initialize colocated jj only if `.jj/` is absent;
verify that `alpha@origin` exists before tracking it; set local
`core.hooksPath = .githooks` only if `.githooks/` is a directory. Without that directory,
leave any existing hooks setting untouched. The helper must not fetch, rebase, move `alpha`, or
write outside the consumer repository.

## Optional TypeScript SDK portability split

Use this only for a package that promises a runtime-neutral library entrypoint. Keep the public
library config separate from runtime and test checks:

```jsonc
// tsconfig.json — library surface
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "types": [], "lib": ["ESNext", "DOM"] },
  "files": ["src/index.ts"],
  "include": []
}
```

```jsonc
// tsconfig.runtime.json — runtime, scripts, and tests
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "types": ["bun"], "lib": ["ESNext", "DOM"] },
  "include": ["**/*.ts"],
  "exclude": ["node_modules"]
}
```

Run both checks from the package's `typecheck` script. Add a browser-bundle test for the public
entrypoint using the project's bundler with its browser target; fail on unresolved Node/Bun
imports or runtime-only globals. Keep this preset opt-in: server-only packages and packages
without a browser-consumer promise need no second config or bundle test.

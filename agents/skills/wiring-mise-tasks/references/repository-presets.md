# Optional TypeScript SDK portability split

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

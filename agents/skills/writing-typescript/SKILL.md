---
name: writing-typescript
description: >-
  House TypeScript style. Failures are base-usecase-grounding UGP-1/UGP-2: better-result `TaggedError`
  per refused usecase, `Result<T, E>` returns composed by `Result.gen`, ts-pattern `.exhaustive()` on
  `_tag`, `throw` only for defects. Also: inference or `satisfies` over `as`; `??` not `||`;
  `undefined`/`null` before `""` sentinels; `ts-pattern` over `switch`; zod `safeParse` over
  hand-written guards. Use when writing or reviewing TypeScript. Project setup, tsconfig, lint level →
  configuring-typescript-projects; prose → linting-prose; Bun script/runtime craft — spawn,
  bunx, deps, script anatomy (→ writing-bun-scripts).
paths: "**/*.{ts,tsx}"
---

# Writing TypeScript — house style

> **Version**: v2612.2.0 (2026-12-23) — project setup and adding lint rules moved to `configuring-typescript-projects`.
> A lean per-filetype style floor; extend as house TS conventions accrete.

## Failures: UGP-1 and UGP-2 in TypeScript

The reasons are `base-usecase-grounding`'s UGP-1 (boundary) and UGP-2 (composition); this is their
TypeScript form with `better-result` (3.x) and `ts-pattern`. Apply it to every function that can be refused.

- **One `TaggedError` per refused usecase.** `class Expired extends TaggedError("Expired")<{ at: Date; message: string }> {}`,
  named for what the caller does next, its fields typed. Tags never become `Error`, a string or `null`.
- **A fallible function returns `Result<T, E>`**, `E` the union of those classes. A refusal is never a
  `throw`, `null`, `[]`, `""` or a default; `throw` is for a defect (bug, exhausted resource) only.
  A library that throws is wrapped where it is called: `Result.tryPromise({ try, catch: (cause) => new Unavailable({ .. }) })`
  (`Result.try` for sync). A catch-all that returns one generic value, or rethrows a new `Error`, flattens the type.
- **Compose stages with `Result.gen`** (`yield*` each `Result`; async: `yield* Result.await(p)`), or `andThen`
  for two steps. The error union is inferred, so no `as`; do not `unwrap` in the middle.
- **Branch on `_tag` with `ts-pattern`:** `match(e).with({ _tag: "X" }, ..).exhaustive()` — adding a class
  breaks the build at every branch. Never on `message`, never `instanceof`.
- **The display text comes from the tag and fields** in that same exhaustive match, not from `String(e)`,
  `` `${e}` `` or `e.message`; the tag survives to the screen and the log.

```ts
class NotFound extends TaggedError("NotFound")<{ id: string; message: string }> {}
class Expired extends TaggedError("Expired")<{ at: Date; message: string }> {}
class RoomFull extends TaggedError("RoomFull")<{ room: string; message: string }> {}

const loadInvite = (id: string, now: Date): Result<Invite, NotFound | Expired> => { .. };
const reserveSeat = (room: string): Result<number, RoomFull> => { .. };

export const accept = (id: string, now: Date) =>
  Result.gen(function* () {
    const invite = yield* loadInvite(id, now); // NotFound | Expired
    const seat = yield* reserveSeat(invite.room); // RoomFull
    return Result.ok({ invite, seat });
  }); // Result<{ invite; seat }, NotFound | Expired | RoomFull>

export const sentence = (e: NotFound | Expired | RoomFull): string =>
  match(e)
    .with({ _tag: "NotFound" }, ({ id }) => `Invite ${id} does not exist.`)
    .with({ _tag: "Expired" }, ({ at }) => `This invite expired on ${at.toISOString()}.`)
    .with({ _tag: "RoomFull" }, ({ room }) => `${room} is full.`)
    .exhaustive();
```

## Style rules

Each rule changes what you write. Prefer the `✅` form; flag the `❌` in review.

- **Inference / `satisfies` over `as`.** An `as` cast asserts a type the compiler can't verify —
  it silences errors instead of proving them. Avoid `const cfg = x as Config`.
  Let inference work, or use `const cfg = { .. } satisfies Config` to check compatibility.
  A pile of `as` casts is a design smell — the types aren't modeling the data.
- **`??` not `||` for defaults.** `||` treats `0`, `""`, `false` as absent — a bug when those are
  valid values. `❌ const n = count || 10` → `✅ const n = count ?? 10` (only null/undefined fall through).
- **Model absence honestly.** Ask whether `undefined`/`null` describes absence instead of a sentinel.
  For `name: string = ""`, decide whether `""` is a real name or an unset value.
  Prefer `name?: string` / `name: string | null` for the latter.
- **`ts-pattern` over `switch` / nested ternaries**, for every union, not only error tags.
  `❌ switch (kind) { .. }` / `a ? b ? c : d : e` → `✅ match(value).with(.., () => ..).exhaustive()`.
- **zod `safeParse` over hand-written type guards.** A hand-rolled `function isFoo(x): x is Foo`
  can drift from the type. Parse unknown input with the project's boundary schema and use the
  successful parsed output, not the original input asserted as a type.
  Derive the output type from that schema; record input/output differences when transformations apply.
  `satisfies`, brands, and annotations alone do not validate external values.
- **Template literal for controlled text; encoder/binder for a target language.**
  Use backticks for controlled text; ordinary `"` needs no source escape there.
  This does not escape data for JSON/HTML/SQL/shell. Use `JSON.stringify({ name, score })` for JSON.
  Use the target's DOM/framework, query parameters, argument vectors, or URL builder for other formats.
  Never pre-escape an interpolated value. A literal backtick
  or `${` is the remaining source-syntax exception; escape it only as literal syntax, not data.

## Cut

Which usecases are refused, invariant placement, schema/type authority and construction-path design →
`base-usecase-grounding`. This skill keeps TypeScript syntax and library idioms; the principle does not
mandate a new dependency — in a zero-config standalone script keep the shape (a returned
`{ _tag }` union, not a throw) without `better-result`.

Follow repository instructions for implementation and debugging. Prose/wording → `linting-prose`.
This skill is ONLY the TypeScript-idiom floor.
Bun runtime & script craft — how a local script is built/run/tested/shipped, spawn/timeout,
bunx, the dependency ladder → `writing-bun-scripts`; in zero-config standalone scripts its
zero-dep floor beats this file's `ts-pattern`/`zod` rows (hand-rolled narrowing is the accepted
form until the script graduates to a package.json project). Seam owned there — agrees in
substance, do not diff for byte-identity.

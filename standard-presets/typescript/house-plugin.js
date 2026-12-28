// The house's own rules. Copied into other repositories, where it is linted like any file: it imports nothing but Node's modules, and
// says every refusal as a selector. Each prohibition is a rule with a name, never an entry of one no-restricted-* list: whoever
// relaxes one entry of a list for a path has to copy the others, and a copy misses what is added later.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cwd } from "node:process";

/**
 * A rule that reports every node its selectors match.
 * @param {string} message
 * @param {string[]} selectors
 */
export const ban = (message, ...selectors) => ({
  meta: {
    type: "problem",
    schema: [],
    messages: { banned: message },
    // What lint-level compares: the forms themselves, whichever name or list another repository keeps them under.
    docs: { refuses: selectors },
  },
  /** @param {{ report: (found: { node: unknown; messageId: string }) => void }} context */
  create: (context) =>
    Object.fromEntries(
      selectors.map((selector) => [
        selector,
        /** @param {unknown} node */
        (node) => {
          context.report({ node, messageId: "banned" });
        },
      ]),
    ),
});

const BUILT_IN_ERROR =
  "/^(Error|(Type|Range|Syntax|Reference|Eval|URI|Aggregate)Error)$/";
const ERR =
  "CallExpression[callee.object.name=/^(Result|Outcome)$/][callee.property.name='err']";
const FAILURE_TYPE =
  "TSTypeReference[typeName.name=/^(Result|Outcome)$/] > TSTypeParameterInstantiation";
const ASSERTS =
  ":not(:has(CallExpression[callee.name=/^(expect|assert)/], CallExpression[callee.object.name=/^(expect|assert)$/]))";

// A name that begins with max or min. The names that JSON Schema, CSS and Node chose are not ours to order.
const LIMIT_FIRST =
  "[name=/^(?!(?:maxItems|minItems|maxLength|minLength|minContains|maxContains|maxProperties|minProperties|maxWidth|minWidth|maxHeight|minHeight|maxBuffer)$)(?:(?:MAX|MIN)_|(?:max|min|Max|Min)[A-Z])/]";

/** The repository that is linted: this file itself may be reached through a link that leads out of it. */
const REPOSITORY = cwd();
// It looks at the checkout in which lint runs: a file that is there and not committed passes here, and push refuses it, since push checks a
// new checkout.
const pathExists = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      banned:
        "this path is not in the repository: name the file where it is now. For a path that is meant to be absent, or made at run time, write `${REPO_ROOT}/…`.",
    },
    docs: { refuses: [] },
  },
  /** @param {{ report: (found: { node: unknown; messageId: string }) => void }} context */
  create: (context) => ({
    /** @param {{ arguments: { type: string; value?: unknown }[] }} node */
    "CallExpression[callee.name='join'][arguments.0.name='REPO_ROOT']": (
      node,
    ) => {
      const parts = [];
      for (const { type, value } of node.arguments.slice(1)) {
        if (type !== "Literal" || typeof value !== "string") break;
        parts.push(value);
      }
      if (!existsSync(join(REPOSITORY, ...parts)))
        context.report({ node, messageId: "banned" });
    },
  }),
};

export default {
  meta: { name: "house" },
  rules: {
    "no-switch": ban(
      "switch is banned: use an if/else chain or a lookup table, which work in every file; ts-pattern's match(..).exhaustive() is equally fine in a file that already imports an npm package.",
      "SwitchStatement",
    ),
    "no-nested-ternary": ban(
      "nested ternaries are banned: one level max; beyond that ts-pattern's match(), an if/else chain, or early returns.",
      "ConditionalExpression ConditionalExpression",
    ),
    "no-try": ban(
      'try is banned (catch AND finally): errors as values — better-result\'s Result.try({ try, catch }) / Result.tryPromise({ try, catch }), always with catch so the error keeps its meaning (in dotfiles import Result from tools/shared/src/result.ts, which works before bun install; elsewhere and in a self-contained skill script, import it from "better-result"); cleanup via using / await using / DisposableStack, or promise.finally().',
      "TryStatement",
    ),
    "no-throw": ban(
      "throw is banned: no-try left nothing to catch it, so a throw is a crash path no type shows. Return the failure as a value the caller cannot mistake for success — better-result's Result.err(...) (Result.ok(...) for success), with a TaggedError class when callers must tell failures apart; an async function returns Promise<Result<T, E>>. Never return a default or the input itself in place of the failure. A lookup that finds nothing is absence, not failure: return undefined. The entry point matches the result, prints the message and sets process.exitCode. Code that throws (a library, JSON.parse) is wrapped once with Result.try/Result.tryPromise.",
      "ThrowStatement",
    ),
    "no-promise-reject": ban(
      "Promise.reject is a throw by another name (no-throw): return Promise<Result<T, E>> holding better-result's Result.err(...).",
      "CallExpression[callee.object.name='Promise'][callee.property.name='reject']",
    ),
    "no-stdin-listener": ban(
      "a listener on process.stdin keeps the process alive after it has its answer: reclaim-purge printed '✅ purge 完了' and then hung (2026-10-06). Read one line with prompt() (null on EOF), all of stdin with Bun.stdin.text() (hooks: readStdinJson).",
      "CallExpression[callee.object.object.name='process'][callee.object.property.name='stdin'][callee.property.name=/^(on|once|addListener|prependListener|prependOnceListener)$/]",
    ),
    "no-type-predicate": ban(
      "hand-written `x is T` guard is banned (writing-typescript): parse the value with a zod schema (safeParse) and use the parsed output; a guard drifts from the type it guards.",
      "TSTypePredicate",
    ),
    "no-in-probe": ban(
      "the `in` operator is banned (writing-typescript): a key probe is an unchecked shape claim. Parse the value with a zod schema (safeParse); for your own union use a discriminant tag; for a record's own key, Object.hasOwn(record, key).",
      "BinaryExpression[operator='in']",
    ),
    "no-as-cast": ban(
      "`as` cast is banned (writing-typescript): it asserts a type the compiler cannot verify. Parse with a zod schema, or use `satisfies` / inference. (`as const` is allowed.)",
      "TSAsExpression:not([typeAnnotation.typeName.name='const'])",
    ),
    "no-angle-cast": ban(
      "`<T>value` cast is banned (writing-typescript): parse with a zod schema, or use `satisfies` / inference.",
      "TSTypeAssertion",
    ),
    "no-json-parse": ban(
      "JSON.parse is banned (zod first). Decode JSON text with zod in one step: `jsonOf(Schema).safeParse(text)` — jsonOf/jsonText from the repo's zod module (dotfiles: agents/hooks/zod.ts; another repo: its copy from standard-presets/typescript/zod.ts). It returns the typed value, or a zod error that covers both bad JSON (code invalid_format) and the wrong shape: no try, no `unknown` round-trip, no annotation. For the raw JSON value use `jsonText` from the same module.",
      "CallExpression[callee.object.name='JSON'][callee.property.name='parse']:not(CallExpression[callee.object.name='z'][callee.property.name='codec'] *)",
    ),
    "no-throwing-parse": ban(
      "a throwing `.parse(...)` is banned (zod first): use `.safeParse(...)` and handle the failure as a value — `jsonOf(Schema).safeParse(text)` for JSON text, `Schema.safeParse(value)` otherwise. `jsonText.parse` and `jsonOf(..).parse` are the same throw. The one exemption is Bun's own text parsers (Bun.TOML.parse, Bun.YAML.parse — no safe variant): call one inside attempt() and pass its value to Schema.safeParse.",
      "CallExpression[callee.property.name='parse']:not([callee.object.name='JSON']):not([callee.object.object.name='Bun'])",
    ),
    "no-untyped-json-body": ban(
      "`.json()` returns `any` (zod first): read `.text()` and decode it with `jsonOf(Schema).safeParse(text)` (the repo's zod module: dotfiles agents/hooks/zod.ts, elsewhere standard-presets/typescript/zod.ts), so the body is validated where it enters.",
      "CallExpression[callee.property.name='json'][arguments.length=0]:not([callee.object.name='z'])",
    ),
    "no-zod-any": ban(
      "z.any() switches the type check off: use z.unknown(), or a precise schema.",
      "CallExpression[callee.object.name='z'][callee.property.name='any']",
    ),
    "no-bun-env": ban(
      "Read process.env: one name for the environment.",
      "MemberExpression[object.name='Bun'][property.name='env']",
    ),
    "no-bun-std-write": ban(
      "Bun.write to Bun.stdout or Bun.stderr writes from the start of a redirected file, over the lines before it: use process.stdout.write or process.stderr.write.",
      "MemberExpression[object.name='Bun'][property.name='stdout']",
      "MemberExpression[object.name='Bun'][property.name='stderr']",
    ),
    // An imported class is not judged, since its declaration is not in view: throw is banned, so a class that extends Error has no
    // use here but this one.
    "no-untagged-failure": ban(
      "the failure of a Result names which refusal it is, so that a caller branches on a name and never on a sentence: a class that extends TaggedError, or an object with a literal _tag, kind or code. A string, a template literal, a built-in Error and an object without a name do not.",
      `${ERR} > :matches(Literal, TemplateLiteral).arguments`,
      `${ERR} > NewExpression.arguments[callee.name=${BUILT_IN_ERROR}]`,
      `${ERR} > ObjectExpression.arguments:not(:has(> SpreadElement)):not(:has(> Property[key.name=/^(_tag|failure)$/])):not(:has(> Property[key.name=/^(kind|code)$/][value.raw=/^["']/])):not(:has(> Property[key.name=/^(kind|code)$/][value.type='TSAsExpression']))`,
      `${FAILURE_TYPE} > :matches(TSStringKeyword, TSTemplateLiteralType, TSUnknownKeyword):nth-child(2)`,
      `${FAILURE_TYPE} > TSTypeReference:nth-child(2)[typeName.name=${BUILT_IN_ERROR}]`,
      `${FAILURE_TYPE} > TSTypeLiteral:nth-child(2):not(:has(> TSPropertySignature[key.name=/^(_tag|failure)$/])):not(:has(> TSPropertySignature[key.name=/^(kind|code)$/][typeAnnotation.typeAnnotation.type!=/^TS(String|Number)Keyword$/]))`,
    ),
    "no-raw-catch": ban(
      "the catch hands the caught value on without a name, so 'not there' and 'not allowed' look the same: give a TaggedError class that names what was refused.",
      "CallExpression[callee.property.name=/^try(Promise)?$/] > ObjectExpression > Property[key.name='catch'] > Identifier.value[name=/^(String|errorMessage)$/]",
      "CallExpression[callee.property.name=/^try(Promise)?$/] > ObjectExpression > Property[key.name='catch'] > ArrowFunctionExpression.value > Identifier.body",
    ),
    "no-hand-made-result": ban(
      "a union of { ok: true } and { ok: false } is a second kind of Result, which joins with no other: return better-result's Result.",
      "TSUnionType:has(TSPropertySignature[key.name='ok'][typeAnnotation.typeAnnotation.literal.value=true]):has(TSPropertySignature[key.name='ok'][typeAnnotation.typeAnnotation.literal.value=false])",
    ),
    "no-instanceof-failure": ban(
      "instanceof is false for the same class loaded twice, as in a bundle: tell a failure by its tag, X.is(error) or match on _tag.",
      "BinaryExpression[operator='instanceof'][right.name!=/^(Error|Ok|Err|Map|Set|WeakMap|Date|RegExp|Promise|URL|Uint8Array|ArrayBuffer|Buffer|Blob|File|FormData|Request|Response|Headers|ReadableStream|AbortSignal|Event|\\w*Event|Node|Element|(HTML|SVG)\\w*Element)$/]",
    ),
    "no-neverthrow": ban(
      "two Result libraries in one repository do not join: import better-result.",
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression)[source.value='neverthrow']",
    ),
    "no-climbing-path": ban(
      "a path that climbs breaks silently when a file moves: start at one constant for the root of the repository, or at dirname(path) of a path that is given.",
      "CallExpression:matches([callee.name=/^(join|resolve)$/], [callee.property.name=/^(join|resolve)$/]) > Literal.arguments[value=/(^|\\/)\\.\\.(\\/|$)/]",
      "NewExpression[callee.name='URL'] > Literal.arguments[value=/^\\.\\.\\//]",
    ),
    "path-exists": pathExists,
    "no-zod-custom": ban(
      "z.custom() gives a type that nothing checked, or that a hand-written guard claims: describe the value with a schema.",
      "CallExpression[callee.object.name='z'][callee.property.name='custom']",
    ),
    "no-computed-import": ban(
      "a specifier built at run time hides the module from the type check, the bundler and knip: import a literal specifier.",
      "ImportExpression[source.type!='Literal']",
    ),
    "no-test-module-import": ban(
      "importing a test file runs its tests again: put what two tests need in a file of its own.",
      ":matches(ImportDeclaration, ImportExpression, ExportNamedDeclaration, ExportAllDeclaration)[source.value=/\\.(test|e2e)(\\.tsx?)?$/]",
    ),
    "no-expect-helper-without-assertion": ban(
      "bun:test/expect-expect counts a call of expect* as an assertion: a function so named calls expect, assert or another expect* itself, or takes another name.",
      `FunctionDeclaration[id.name=/^expect[A-Z]/]${ASSERTS}`,
      `VariableDeclarator[id.name=/^expect[A-Z]/][init.type=/^(ArrowFunctionExpression|FunctionExpression)$/]${ASSERTS}`,
    ),
    "no-unwrap": ban(
      "unwrap() is a throw by another name: return the Result, or match it where the failure is handled.",
      "CallExpression[callee.property.name=/^unwrap(Err)?$/]",
    ),
    "no-leading-limit-word": ban(
      "max and min come last, after the unit: pdfBytesMax, not maxPdfBytes. Names of one quantity then begin alike and stand together.",
      `:function > Identifier.params${LIMIT_FIRST}`,
      `AssignmentPattern > Identifier.left${LIMIT_FIRST}`,
      `ObjectPattern > Property > Identifier.value${LIMIT_FIRST}`,
      `:matches(VariableDeclarator, FunctionDeclaration, TSTypeAliasDeclaration, TSInterfaceDeclaration, TSEnumMember) > Identifier.id${LIMIT_FIRST}`,
      `:matches(TSPropertySignature, TSMethodSignature, PropertyDefinition, MethodDefinition) > Identifier.key${LIMIT_FIRST}`,
    ),
    "no-relative-import": ban(
      'a relative path hides which package a file depends on, and changes when either file moves: inside a package use its #\u2026 alias (package.json "imports"), and another package by its name.',
      ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType)[source.value=/^\\.{1,2}\\u002F/]",
    ),
  },
};

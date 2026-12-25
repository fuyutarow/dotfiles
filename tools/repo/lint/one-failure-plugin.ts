// one-failure/no-untagged-failure (UGP-1): the failure a Result carries is a TaggedError, so the refusal keeps its name down to
// the display and the record. Three places write that failure, and the rule reads them:
//   - the argument of `<Result>.err(...)`: a string, a template literal, an object literal and a built-in Error (`new Error(...)`)
//     carry no tag; `new X(...)` is the failure only when X is a class of this repository that extends TaggedError("…")
//     (directly or through another such class);
//   - the `catch` of `<Result>.try(...)` and `.tryPromise(...)` that hands the caught value on as it is, or as its text;
//   - the failure type E of `<Result><T, E>`: string, an object type literal and a built-in Error carry no tag.
// `<Result>` is the local name of an import of `Result` (from tools/shared/src/result.ts), so an alias is followed; a variable or a call as the argument is left to the type rule,
// since a name does not say its type. The classes are read from the tree when the plugin loads (once per lint run).
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { z } from "@dotfiles/shared/src/zod.ts";

// The folders that hold classes; a pattern per folder keeps the scan out of node_modules.
const SOURCE_PATTERNS = [
  "tools/**/*.ts",
  "agents/**/*.ts",
  "config/**/*.ts",
  "standard-presets/**/*.ts",
];
const NOT_SOURCE = /(^|\/)(node_modules|vendor)(\/|$)/u;
const CLASS_EXTENDS = /\bclass\s+(\w+)\s+extends\s+(\w+)/gu;
const RESULT_NAMES = new Set(["Result"]);
const BUILT_IN_ERRORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

const Identifier = z.object({
  type: z.literal("Identifier"),
  name: z.string(),
});
const ImportDeclaration = z.object({ specifiers: z.array(z.unknown()) });
const ImportSpecifier = z.object({
  type: z.literal("ImportSpecifier"),
  imported: Identifier,
  local: Identifier,
});
const Argument = z
  .object({
    type: z.string(),
    callee: z
      .object({ type: z.string(), name: z.string().optional() })
      .loose()
      .optional(),
  })
  .loose();
const ErrCall = z.object({
  callee: z.object({ object: Identifier }),
  arguments: z.array(Argument),
});
const Named = z.object({ type: z.string(), name: z.string().optional() });
const Catch = z.object({
  value: Named.extend({
    params: z.array(Named).optional(),
    body: Named.optional(),
  }),
});
const TypeArgument = z
  .object({ type: z.string(), typeName: Identifier.optional() })
  .loose();
const TypeReference = z.object({
  typeName: Identifier,
  typeArguments: z.object({ params: z.array(TypeArgument) }).nullish(),
});

const sourcePaths = async () =>
  (
    await Promise.all(
      SOURCE_PATTERNS.map(async (pattern) =>
        Array.fromAsync(
          new Bun.Glob(pattern).scan({ cwd: REPO_ROOT, onlyFiles: true }),
        ),
      ),
    )
  )
    .flat()
    .filter((path) => !NOT_SOURCE.test(path))
    .map((path) => join(REPO_ROOT, path));

const classEdges = (text: string) =>
  [...text.matchAll(CLASS_EXTENDS)].map(
    ([, name = "", base = ""]): [string, string] => [name, base],
  );

type Bases = ReadonlyMap<string, readonly string[]>;

/** Each class name and the classes it extends (a name the tree declares twice has both). */
const basesOf = (edges: readonly [string, string][]): Bases =>
  edges.reduce(
    (map, [name, base]) => map.set(name, [...(map.get(name) ?? []), base]),
    new Map<string, string[]>(),
  );

/** Whether a class extends TaggedError(...) directly or through a class that does; a name declared twice is tagged when one declaration is. */
const isTagged = (name: string, bases: Bases, depth = 0): boolean =>
  (bases.get(name) ?? []).some(
    (base) =>
      base === "TaggedError" || (depth < 8 && isTagged(base, bases, depth + 1)),
  );

/** Each class of the tree and the classes it extends. */
const classesOfTree: Bases = basesOf(
  (
    await Promise.all(
      (await sourcePaths()).map(async (path) =>
        classEdges(await Bun.file(path).text()),
      ),
    )
  ).flat(),
);

const UNTAGGED_VALUES = new Set([
  "Literal",
  "TemplateLiteral",
  "ObjectExpression",
]);
const UNTAGGED_TYPES = new Set([
  "TSStringKeyword",
  "TSTypeLiteral",
  "TSTemplateLiteralType",
  // A type that says nothing of the failure at all.
  "TSUnknownKeyword",
]);

/** Whether an argument of `.err(...)` is a failure without a tag (or one this rule cannot confirm is tagged: a `new` of an unknown class). */
const untaggedValue = (argument: z.infer<typeof Argument>, bases: Bases) => {
  if (UNTAGGED_VALUES.has(argument.type)) return true;
  if (argument.type !== "NewExpression") return false;
  const name = argument.callee?.name;
  return (
    name === undefined || BUILT_IN_ERRORS.has(name) || !isTagged(name, bases)
  );
};

/** Whether the failure type E of a Result is a type without a tag. */
const untaggedType = (failure: z.infer<typeof TypeArgument>) =>
  UNTAGGED_TYPES.has(failure.type) ||
  (failure.type === "TSTypeReference" &&
    failure.typeName !== undefined &&
    BUILT_IN_ERRORS.has(failure.typeName.name));

type Context = {
  report: (descriptor: { node: unknown; messageId: string }) => void;
  sourceCode: { text: string };
};

const noUntaggedFailure = {
  meta: {
    type: "problem",
    messages: {
      err: 'the failure of a Result is a TaggedError: Result.err(new Denied({ … })), where Denied is a class that extends TaggedError("Denied") (better-result). A string, a template literal, an object literal and the built-in Error carry no tag, so a caller cannot tell which refusal it is and the display falls back to a generic text (UGP-1). One class for each refusal of a usecase.',
      type: "the failure type E of a Result is a TaggedError class, or a union of them: not string, an object type literal or a built-in Error, which carry no tag (UGP-1).",
    },
  },
  create: (context: Context) => {
    const results = new Set<string>();
    // The classes of the tree, and those of this file, which win for the names it declares (a file the scan has not read,
    // or one changed since, and a name another file declares otherwise).
    const bases: Bases = new Map([
      ...classesOfTree,
      ...basesOf(classEdges(context.sourceCode.text)),
    ]);
    return {
      ImportDeclaration: (node: unknown) => {
        for (const specifier of ImportDeclaration.safeParse(node).data
          ?.specifiers ?? []) {
          const parsed = ImportSpecifier.safeParse(specifier);
          if (parsed.success && RESULT_NAMES.has(parsed.data.imported.name))
            results.add(parsed.data.local.name);
        }
      },
      "CallExpression[callee.type='MemberExpression'][callee.property.name='err']":
        (node: unknown) => {
          const call = ErrCall.safeParse(node);
          const argument = call.data?.arguments[0];
          if (
            call.success &&
            results.has(call.data.callee.object.name) &&
            argument !== undefined &&
            untaggedValue(argument, bases)
          )
            context.report({ node, messageId: "err" });
        },
      TSTypeReference: (node: unknown) => {
        const reference = TypeReference.safeParse(node);
        const failure = reference.data?.typeArguments?.params[1];
        if (
          reference.success &&
          results.has(reference.data.typeName.name) &&
          failure !== undefined &&
          untaggedType(failure)
        )
          context.report({ node, messageId: "type" });
      },
    };
  },
};

// one-failure/no-raw-catch: the same, for what a Result catches.
const noRawCatch = {
  meta: {
    type: "problem",
    messages: {
      raw: "the catch gives the caught value no tag, so 'not there' and 'not allowed' look the same: `catch: fileFailure(path)` for a file (tools/shared/src/files.ts), `run([...], { timeoutMs })` for a program (tools/shared/src/program.ts), else a TaggedError class that names what was refused (UGP-1).",
    },
  },
  create: (context: Context) => ({
    "CallExpression[callee.property.name=/^try(Promise)?$/] > ObjectExpression > Property[key.name='catch']":
      (node: unknown) => {
        const parsed = Catch.safeParse(node);
        if (!parsed.success) return;
        const { value } = parsed.data;
        const asText =
          value.type === "Identifier" &&
          (value.name === "errorMessage" || value.name === "String");
        const asIs =
          value.type === "ArrowFunctionExpression" &&
          value.body?.type === "Identifier" &&
          value.body.name === value.params?.[0]?.name;
        if (asText || asIs) context.report({ node, messageId: "raw" });
      },
  }),
};

export default {
  meta: { name: "one-failure" },
  rules: {
    "no-untagged-failure": noUntaggedFailure,
    "no-raw-catch": noRawCatch,
  },
};

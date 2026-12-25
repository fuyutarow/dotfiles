// The house's own rules. Copied into other repositories, where it is linted like any file: it imports nothing, names no path, and
// says every refusal as a selector.

/**
 * A rule that reports every node its selectors match.
 * @param {string} message
 * @param {string[]} selectors
 */
const ban = (message, ...selectors) => ({
  meta: { type: "problem", schema: [], messages: { banned: message } },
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

export default {
  meta: { name: "house" },
  rules: {
    // An imported class is not judged, since its declaration is not in view: throw is banned, so a class that extends Error has no
    // use here but this one.
    "no-untagged-failure": ban(
      "the failure of a Result names which refusal it is, so that a caller branches on a name and never on a sentence: a class that extends TaggedError, or an object with a literal _tag, kind or code. A string, a template literal, a built-in Error and an object without a name do not.",
      `${ERR} > :matches(Literal, TemplateLiteral).arguments`,
      `${ERR} > NewExpression.arguments[callee.name=${BUILT_IN_ERROR}]`,
      `${ERR} > ObjectExpression.arguments:not(:has(> SpreadElement)):not(:has(> Property[key.name=/^(_tag|failure)$/])):not(:has(> Property[key.name=/^(kind|code)$/][value.raw=/^["']/])):not(:has(> Property[key.name=/^(kind|code)$/][value.type='TSAsExpression']))`,
      `${FAILURE_TYPE} > :matches(TSStringKeyword, TSTemplateLiteralType):nth-child(2)`,
      `${FAILURE_TYPE} > TSTypeReference:nth-child(2)[typeName.name=${BUILT_IN_ERROR}]`,
      `${FAILURE_TYPE} > TSTypeLiteral:nth-child(2):not(:has(> TSPropertySignature[key.name=/^(_tag|failure)$/])):not(:has(> TSPropertySignature[key.name=/^(kind|code)$/][typeAnnotation.typeAnnotation.type!=/^TS(String|Number)Keyword$/]))`,
    ),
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

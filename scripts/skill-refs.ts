// G1 (reference lint) and G2 (duplicate-definition lint) over skill documents.
//
// G1: every skill-name reference, every rule id (`UGP-1` shape) and every theorem
//     derivation source (`導出：P2`) in a skill body must resolve. A name that does not exist,
//     a name that is retired, and an id with no definition line are reported.
// G2: a rule id is defined in exactly one place. A text "defines" an id when the id is followed by
//     a label and a full-width colon and then text (`UGP-1 境界：失敗しうる操作は …`), at the start
//     of a list item or inside a sentence; a copy cites the id and never copies the sentence.
//
// One rule over any set of roots. A root holds skills as `agents/skills/*/SKILL.md` (dotfiles
// shape) and/or `prompts/<prefix>/<slug>.md` (standard-skills shape, skill name `<prefix>-<slug>`);
// the shape is detected per root. Retired names come from `archives/skills/` of any root.
// Self-contained on purpose: it must run from another repository by path.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

/** Which kind of file a document is (the scope rule is above `skillFiles`). */
export type DocKind = "SKILL.md" | "references" | "triggers.md" | "prompt";

export type Finding = {
  kind: DocKind;
  path: string;
  line: number;
  ref: string;
  reason: string;
};

export type Report = {
  findings: Finding[];
  roots: string[];
  documents: number;
  documentsByKind: Record<DocKind, number>;
  findingsByKind: Record<DocKind, number>;
  references: number;
  definitions: number;
  /** The defined ids and how many places define each. */
  definitionIds: Record<string, number>;
};

/** The lint could not run (bad roots, unreadable tree); distinct from findings in the skills. */
export class SkillRefsError extends TaggedError("SkillRefsError")<{
  message: string;
}> {}

/** Principle id → the skill that states it (owner decision, standard-skills redesign phase 2). */
const PRINCIPLES: Readonly<Record<string, string>> = {
  P1: "base-essence",
  P2: "base-usecase-grounding",
};

/** Prefix spellings that name another prefix's skills (`firedancer:x` is skill `fd-x`). */
const PREFIX_ALIAS: Readonly<Record<string, string>> = { firedancer: "fd" };
const BASE_PREFIXES = ["base", "biz", "fd", "firedancer"];

/**
 * English compounds that begin with a prefix spelling (`base-`, `fd-`, ...) and are not skill
 * names. A word listed here is skipped only while no skill of that name exists or is retired
 * (a real `base-image` skill would be checked like any other). Each entry states the prose it
 * stands for; this is a list of words, not a baseline of known violations.
 */
const PROSE_COMPOUNDS: Readonly<Record<string, string>> = {
  "base-relative": "relative to a base (base-relative sequence allocation)",
  "base-visible": "visible in the base revision (base-visible ID reuse)",
  "base-standard": "the base standard (base-standard/profile distinction)",
  "base-image": "container base image (`vastai/base-image`)",
};

type Doc = {
  kind: DocKind;
  rel: string;
  abs: string;
  skill: string;
  lines: string[];
};

type Archive = { retired: Set<string>; successors: Map<string, Set<string>> };
type Place = { doc: Doc; line: number };
type Emit = (line: number, ref: string, reason: string) => void;

const fail = (message: string): Result<never, SkillRefsError> =>
  Result.err(new SkillRefsError({ message }));

// A path below a regular file (`README.md/SKILL.md`) is ENOTDIR, which statSync throws even with
// throwIfNoEntry: false; it is the same answer as "absent".
const kindOf = (path: string): "dir" | "file" | undefined => {
  const stat = Result.try(() => statSync(path, { throwIfNoEntry: false }));
  if (stat.isErr() || stat.value === undefined) return undefined;
  if (stat.value.isDirectory()) return "dir";
  return stat.value.isFile() ? "file" : undefined;
};

const readText = (path: string): Result<string, SkillRefsError> =>
  Result.try({
    try: () => readFileSync(path, "utf8"),
    catch: (cause) =>
      new SkillRefsError({ message: `cannot read ${path}: ${String(cause)}` }),
  });

const listDir = (path: string): Result<string[], SkillRefsError> =>
  Result.try({
    try: () => readdirSync(path).toSorted(),
    catch: (cause) =>
      new SkillRefsError({ message: `cannot list ${path}: ${String(cause)}` }),
  });

function makeDoc(
  kind: DocKind,
  rel: string,
  abs: string,
  skill: string,
): Result<Doc, SkillRefsError> {
  return readText(abs).map((text) => ({
    kind,
    rel,
    abs,
    skill,
    lines: text.split("\n"),
  }));
}

/**
 * Scope of a dotfiles-shape root, decided by the kind of file, not by a count of known findings:
 *   SKILL.md             what the agent loads when the skill fires              -> checked
 *   references/**\/*.md  read by the agent when SKILL.md sends it there         -> checked
 *   tests/triggers.md    the routing expectations (which skill takes which
 *                        request); a stale name there is a wrong expectation   -> checked
 *   tests/*-ledger.md    records of past verification runs. They quote the names
 *   and other tests/**   that were current when the run happened; they are
 *                        history and are not rewritten                         -> not checked
 * Anything else in a skill directory (scripts, templates, licences) is not skill text.
 * A prompts-shape root holds one document per skill, and only those documents are checked.
 */
function skillFiles(dir: string): { kind: DocKind; rel: string }[] {
  const glob = new Bun.Glob("references/**/*.md");
  const references = Array.from(glob.scanSync({ cwd: dir })).toSorted();
  const hasTriggers = kindOf(join(dir, "tests", "triggers.md")) === "file";
  return [
    { kind: "SKILL.md" as const, rel: "SKILL.md" },
    ...references.map((rel) => ({ kind: "references" as const, rel })),
    ...(hasTriggers
      ? [{ kind: "triggers.md" as const, rel: "tests/triggers.md" }]
      : []),
  ];
}

function skillDocs(root: string, name: string): Result<Doc[], SkillRefsError> {
  const docs: Doc[] = [];
  for (const file of skillFiles(join(root, "agents", "skills", name))) {
    const rel = `agents/skills/${name}/${file.rel}`;
    const doc = makeDoc(file.kind, rel, join(root, rel), name);
    if (doc.isErr()) return Result.err(doc.error);
    docs.push(doc.value);
  }
  return Result.ok(docs);
}

function dotfilesDocs(root: string): Result<Doc[], SkillRefsError> {
  const base = join(root, "agents", "skills");
  const names = listDir(base);
  if (names.isErr()) return Result.err(names.error);
  const docs: Doc[] = [];
  for (const name of names.value) {
    if (kindOf(join(base, name, "SKILL.md")) !== "file") continue;
    const found = skillDocs(root, name);
    if (found.isErr()) return Result.err(found.error);
    docs.push(...found.value);
  }
  return Result.ok(docs);
}

function promptDocsIn(
  base: string,
  prefix: string,
): Result<Doc[], SkillRefsError> {
  if (kindOf(join(base, prefix)) !== "dir") return Result.ok([]);
  const files = listDir(join(base, prefix));
  if (files.isErr()) return Result.err(files.error);
  const docs: Doc[] = [];
  for (const file of files.value.filter((f) => f.endsWith(".md"))) {
    const skill = `${PREFIX_ALIAS[prefix] ?? prefix}-${file.slice(0, -3)}`;
    const doc = makeDoc(
      "prompt",
      `prompts/${prefix}/${file}`,
      join(base, prefix, file),
      skill,
    );
    if (doc.isErr()) return Result.err(doc.error);
    docs.push(doc.value);
  }
  return Result.ok(docs);
}

function promptDocs(root: string): Result<Doc[], SkillRefsError> {
  const base = join(root, "prompts");
  const prefixes = listDir(base);
  if (prefixes.isErr()) return Result.err(prefixes.error);
  const docs: Doc[] = [];
  for (const prefix of prefixes.value) {
    const found = promptDocsIn(base, prefix);
    if (found.isErr()) return Result.err(found.error);
    docs.push(...found.value);
  }
  return Result.ok(docs);
}

function collectDocs(root: string): Result<Doc[], SkillRefsError> {
  const hasDotfiles = kindOf(join(root, "agents", "skills")) === "dir";
  const hasPrompts = kindOf(join(root, "prompts")) === "dir";
  if (!hasDotfiles && !hasPrompts) {
    return fail(
      `root ${root}: no skill location (expected agents/skills/*/SKILL.md or prompts/<prefix>/<slug>.md)`,
    );
  }
  const a = hasDotfiles
    ? dotfilesDocs(root)
    : Result.ok<Doc[], SkillRefsError>([]);
  if (a.isErr()) return a;
  const b = hasPrompts
    ? promptDocs(root)
    : Result.ok<Doc[], SkillRefsError>([]);
  return b.map((docs) => a.value.concat(docs));
}

/** `base:usecase-first_2610.8` and `base-usecase-first` both name skill `base-usecase-first`. */
function canonicalName(prefix: string, slug: string): string {
  return `${PREFIX_ALIAS[prefix] ?? prefix}-${slug.replace(/-+$/u, "")}`;
}

/** Skill names in one table cell: `name` or `prefix:name_version` in backticks. */
function namesInCell(cell: string): string[] {
  const plain = [...cell.matchAll(/`([a-z][a-z0-9-]*)`/gu)].map(
    (m) => m[1] ?? "",
  );
  const prefixed = [
    ...cell.matchAll(/`([a-z]+):([a-z][a-z0-9-]*)(?:_[0-9.]+)?`/gu),
  ].map((m) => canonicalName(m[1] ?? "", m[2] ?? ""));
  return [...plain, ...prefixed];
}

function addTableRow(archive: Archive, line: string): void {
  if (!line.startsWith("|")) return;
  const cells = line.split("|").slice(1, -1);
  const first = cells[0];
  const last = cells.at(-1);
  if (first === undefined || last === undefined || cells.length < 2) return;
  const next = namesInCell(last);
  for (const name of namesInCell(first)) {
    archive.retired.add(name);
    const set = archive.successors.get(name) ?? new Set<string>();
    for (const successor of next) set.add(successor);
    archive.successors.set(name, set);
  }
}

function addArchive(
  archive: Archive,
  dir: string,
): Result<void, SkillRefsError> {
  const entries = listDir(dir);
  if (entries.isErr()) return Result.err(entries.error);
  for (const entry of entries.value) {
    if (kindOf(join(dir, entry)) === "dir") archive.retired.add(entry);
  }
  if (kindOf(join(dir, "README.md")) !== "file") return Result.ok();
  const readme = readText(join(dir, "README.md"));
  if (readme.isErr()) return Result.err(readme.error);
  for (const line of readme.value.split("\n")) addTableRow(archive, line);
  return Result.ok();
}

function collectArchive(roots: string[]): Result<Archive, SkillRefsError> {
  const archive: Archive = { retired: new Set(), successors: new Map() };
  const dirs = roots
    .map((root) => join(root, "archives", "skills"))
    .filter((dir) => kindOf(dir) === "dir");
  if (dirs.length === 0) {
    return fail(
      "no retirement index: none of the roots has archives/skills/ (retired names cannot be told from unknown ones)",
    );
  }
  for (const dir of dirs) {
    const added = addArchive(archive, dir);
    if (added.isErr()) return Result.err(added.error);
  }
  return Result.ok(archive);
}

/**
 * A definition is `<PREFIX>-<n> <label>：<text>` anywhere in a line: the id, whitespace, a label of
 * 1 to 8 characters (no whitespace, no punctuation) and a full-width colon followed by text. The
 * id may open a list item or sit inside a sentence of a paragraph. A citation never has that shape
 * (`UGP-1 に従う`, `（UGP-1）`, `UGP-1・UGP-2`, `系 UGP-1 は …`).
 */
const ID_DEFINITION =
  /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]*-[0-9]+)\s+([^\s：:、。，,（）()]{1,8})：(?=\S)/gu;
const ID_REFERENCE =
  /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]*)-([0-9]+)(?:\s*[〜～~–]\s*([0-9]+))?(?![A-Za-z0-9_-])/gu;
const DERIVATION = /^\s*(?:[-*+>]\s+)?(?:\*\*)?導出[：:]\s*(.*)$/u;
const DERIVATION_SOURCES =
  /^P[0-9]+(?:\s*[・,、/]\s*P[0-9]+|\s*(?:と|及び)\s*P[0-9]+)*/u;

type Names = {
  live: Set<string>;
  archive: Archive;
  successorNames: Set<string>;
  prefixPattern: RegExp;
  barePattern: RegExp | undefined;
};

function buildNames(
  docs: Doc[],
  archive: Archive,
): { names: Names; collisions: Doc[] } {
  const collisions = docs.filter(
    (doc) =>
      (doc.kind === "SKILL.md" || doc.kind === "prompt") &&
      archive.retired.has(doc.skill),
  );
  const live = new Set(docs.map((doc) => doc.skill));
  for (const doc of collisions) live.delete(doc.skill);
  const prefixes = new Set(BASE_PREFIXES);
  for (const doc of docs) {
    const prefix = doc.rel.startsWith("prompts/")
      ? doc.rel.split("/")[1]
      : undefined;
    if (prefix !== undefined) prefixes.add(prefix);
  }
  // Bare names are matched only for hyphenated names: a bare English word that happens to be a
  // retired skill name (`wrangler`) is not a reference.
  const bare = [...new Set([...live, ...archive.retired])]
    .filter((name) => name.includes("-"))
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return {
    collisions,
    names: {
      live,
      archive,
      successorNames: new Set(
        Array.from(archive.successors.values()).flatMap((set) =>
          Array.from(set),
        ),
      ),
      prefixPattern: new RegExp(
        `(?<![A-Za-z0-9_-])(${[...prefixes].join("|")})([:-])([a-z][a-z0-9-]*)`,
        "gu",
      ),
      barePattern:
        bare.length === 0
          ? undefined
          : new RegExp(
              `(?<![A-Za-z0-9_-])(${bare.join("|")})(?![A-Za-z0-9_-])`,
              "gu",
            ),
    },
  };
}

function nameReason(names: Names, name: string): string | undefined {
  if (names.live.has(name)) return undefined;
  if (names.archive.retired.has(name)) {
    const next = [...(names.archive.successors.get(name) ?? [])].filter(
      (n) => n !== name,
    );
    const head = "退役した skill 名（archives/skills の索引にある";
    return next.length === 0
      ? `${head}）`
      : `${head}。後継: ${next.join("、")}）`;
  }
  if (names.successorNames.has(name)) {
    return "実在しない skill 名（退役の索引に後継名として出る旧名）";
  }
  return PROSE_COMPOUNDS[name] === undefined
    ? "実在しない skill 名"
    : undefined;
}

/** Names mentioned on one line: `[reference text, skill name]`, prefixed spellings and known bare names. */
function namesOnLine(names: Names, text: string): [string, string][] {
  const found: [string, string][] = [];
  for (const match of text.matchAll(names.prefixPattern)) {
    const [ref, prefix, , slug] = match;
    if (ref === undefined || prefix === undefined || slug === undefined)
      continue;
    found.push([ref.replace(/-+$/u, ""), canonicalName(prefix, slug)]);
  }
  if (names.barePattern === undefined) return found;
  for (const match of text.matchAll(names.barePattern)) {
    const name = match[1];
    if (name !== undefined) found.push([name, name]);
  }
  return found;
}

/** Lines that form the description: read every turn (frontmatter description, or a prompt's description paragraph). */
function descriptionLines(doc: Doc): Set<number> {
  const out = new Set<number>();
  const lines = doc.lines;
  if (doc.kind === "SKILL.md") {
    if (lines[0]?.trim() !== "---") return out;
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (end < 0) return out;
    const key = lines.findIndex(
      (l, i) => i > 0 && i < end && l.startsWith("description:"),
    );
    if (key < 0) return out;
    out.add(key + 1);
    // a block scalar or a folded plain value continues on the indented or blank lines that follow
    for (let k = key + 1; k < end && /^(?:\s|$)/u.test(lines[k] ?? ""); k++)
      out.add(k + 1);
    return out;
  }
  if (doc.kind === "prompt") {
    const id = lines.findIndex((l) => /^[a-z]+:[a-z0-9-]+_\d/u.test(l));
    if (id < 0) return out;
    let k = id + 1;
    while (
      k < lines.length &&
      (lines[k]?.trim() === "" || lines[k]?.startsWith("#") === true)
    )
      k++;
    for (; k < lines.length && (lines[k]?.trim() ?? "") !== ""; k++)
      out.add(k + 1);
  }
  return out;
}

const DESCRIPTION_REASON =
  "退役した skill 名は description に書けない（一覧に載って毎回読まれるため。現存する skill だけを書く）";

function checkNames(
  names: Names,
  doc: Doc,
  text: string,
  emit: Emit,
  line: number,
  inDescription: boolean,
): number {
  const seen = new Set<string>();
  let counted = 0;
  for (const [ref, name] of namesOnLine(names, text)) {
    if (name === doc.skill || seen.has(ref)) continue;
    seen.add(ref);
    counted++;
    // A retired name may appear in a body, a reference or routing expectations: the index maps it to
    // its archived contract. It may not appear in a description.
    const retiredOnly =
      names.archive.retired.has(name) && !names.live.has(name);
    const retiredReason = inDescription ? DESCRIPTION_REASON : undefined;
    const reason = retiredOnly ? retiredReason : nameReason(names, name);
    if (reason !== undefined) emit(line, ref, reason);
  }
  return counted;
}

/** Ids a reference token stands for: `UGP-1〜3` is UGP-1, UGP-2 and UGP-3. */
function idsOf(prefix: string, from: string, to: string | undefined): string[] {
  const low = Number(from);
  const high = Math.min(Math.max(low, Number(to ?? from)), low + 99);
  return Array.from(
    { length: high - low + 1 },
    (_, i) => `${prefix}-${low + i}`,
  );
}

function checkIds(
  definitions: Map<string, Place[]>,
  idPrefixes: Set<string>,
  text: string,
  emit: Emit,
  line: number,
): number {
  const definitionStarts = new Set(
    Array.from(text.matchAll(ID_DEFINITION)).map((match) => match.index),
  );
  const cited = Array.from(text.matchAll(ID_REFERENCE))
    .filter((match) => !definitionStarts.has(match.index))
    .filter((match) => idPrefixes.has(match[1] ?? ""))
    .flatMap((match) => idsOf(match[1] ?? "", match[2] ?? "0", match[3]));
  for (const id of cited.filter((candidate) => !definitions.has(candidate))) {
    emit(line, id, "定義の無い系の id（系の定義の行がどの root にも無い）");
  }
  return cited.length;
}

function checkDerivation(
  names: Names,
  text: string,
  emit: Emit,
  line: number,
): number {
  const derivation = DERIVATION.exec(text)?.[1];
  const run =
    derivation === undefined
      ? undefined
      : DERIVATION_SOURCES.exec(derivation)?.[0];
  const principles = run?.match(/P[0-9]+/gu) ?? [];
  for (const principle of principles) {
    const skill = PRINCIPLES[principle];
    if (skill === undefined) {
      emit(
        line,
        principle,
        `未定義の原理 ${principle}（原理は ${Object.keys(PRINCIPLES).join("・")} だけ）`,
      );
    } else if (!names.live.has(skill)) {
      emit(
        line,
        principle,
        `導出元 ${principle} の文書 ${skill} が root の一覧に実在しない`,
      );
    }
  }
  return principles.length;
}

function definitionsIn(doc: Doc): [string, Place][] {
  return doc.lines.flatMap((text, index): [string, Place][] => {
    return Array.from(text.matchAll(ID_DEFINITION)).map(
      (match): [string, Place] => [match[1] ?? "", { doc, line: index + 1 }],
    );
  });
}

function collectDefinitions(docs: Doc[]): Map<string, Place[]> {
  const definitions = new Map<string, Place[]>();
  for (const [id, place] of docs.flatMap((doc) => definitionsIn(doc))) {
    definitions.set(id, (definitions.get(id) ?? []).concat(place));
  }
  return definitions;
}

function countByKind(items: { kind: DocKind }[]): Record<DocKind, number> {
  const count = (kind: DocKind): number =>
    items.filter((item) => item.kind === kind).length;
  return {
    "SKILL.md": count("SKILL.md"),
    references: count("references"),
    "triggers.md": count("triggers.md"),
    prompt: count("prompt"),
  };
}

function compareFindings(a: Finding, b: Finding): number {
  const byPath = a.path.localeCompare(b.path);
  if (byPath !== 0) return byPath;
  return a.line === b.line ? a.ref.localeCompare(b.ref) : a.line - b.line;
}

export function checkSkillRefs(
  rootArgs: string[],
  display: (abs: string) => string = (abs) => abs,
): Result<Report, SkillRefsError> {
  if (rootArgs.length === 0) return fail("no --root given");
  const roots = rootArgs.map((root) => resolve(root));
  const missing = roots.find((root) => kindOf(root) !== "dir");
  if (missing !== undefined) return fail(`root ${missing} does not exist`);

  const docs: Doc[] = [];
  for (const root of roots) {
    const found = collectDocs(root);
    if (found.isErr()) return Result.err(found.error);
    docs.push(...found.value);
  }
  const archive = collectArchive(roots);
  if (archive.isErr()) return Result.err(archive.error);

  const findings: Finding[] = [];
  const emitFor =
    (doc: Doc): Emit =>
    (line, ref, reason) => {
      findings.push({
        kind: doc.kind,
        path: display(doc.abs),
        line,
        ref,
        reason,
      });
    };
  const { names, collisions } = buildNames(docs, archive.value);
  for (const doc of collisions) {
    emitFor(doc)(
      1,
      doc.skill,
      "現存する skill が退役の索引にも載っている（どちらかが誤り）",
    );
  }

  const definitions = collectDefinitions(docs);
  for (const [id, places] of definitions) {
    if (places.length < 2) continue;
    for (const place of places) {
      const others = places
        .filter((other) => other !== place)
        .map((other) => `${display(other.doc.abs)}:${other.line}`);
      emitFor(place.doc)(
        place.line,
        id,
        `系 ${id} の定義が ${places.length} か所にある（他: ${others.join("、")}）。写しは id を引くだけで文を写さない`,
      );
    }
  }
  const idPrefixes = new Set(
    [...definitions.keys()].map((id) => id.slice(0, id.lastIndexOf("-"))),
  );

  let references = 0;
  for (const doc of docs) {
    const emit = emitFor(doc);
    const desc = descriptionLines(doc);
    for (const [index, text] of doc.lines.entries()) {
      const line = index + 1;
      references += checkNames(names, doc, text, emit, line, desc.has(line));
      references += checkIds(definitions, idPrefixes, text, emit, line);
      references += checkDerivation(names, text, emit, line);
    }
  }

  findings.sort(compareFindings);
  return Result.ok({
    findings,
    roots,
    documents: docs.length,
    documentsByKind: countByKind(docs),
    findingsByKind: countByKind(findings),
    references,
    definitions: definitions.size,
    definitionIds: Object.fromEntries(
      Array.from(definitions, ([id, places]) => [id, places.length]),
    ),
  });
}

/** Print a path relative to the working directory when it is below it, otherwise `~`-collapsed. */
export function displayPath(abs: string, cwd = process.cwd()): string {
  const rel = relative(cwd, abs);
  if (!rel.startsWith("..") && rel !== "") return rel;
  const home = homedir();
  return abs.startsWith(`${home}/`) ? `~${abs.slice(home.length)}` : abs;
}

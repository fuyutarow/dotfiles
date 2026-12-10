// Command line for the G1/G2 skill reference and duplicate-definition lint (scripts/skill-refs.ts).
//   bun scripts/lint-skill-refs.ts --root <dir> [--root <dir> ...]
// Exit: 0 clean, 1 findings (or a flag Cleye does not know), 2 bad usage or a root that is missing (never a silent pass).
import { cli } from "cleye";
import { checkSkillRefs, displayPath } from "#root/skill-refs.ts";

const USAGE = "usage: bun lint-skill-refs.ts --root <dir> [--root <dir> ...]";

function rejectPrototypeFlag(type: string, flag: string): void {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("unknown flag(s): --__proto__\n");
    process.exit(2);
  }
}

/** `SKILL.md 3, references 5`: the non-zero counts of one kind-keyed tally. */
function byKind(counts: Record<string, number>): string {
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(", ");
}

function main(): number {
  const argv = cli({
    name: "lint-skill-refs",
    strictFlags: true,
    parameters: [],
    flags: {
      root: {
        type: [String],
        description: "A repository that holds skills; repeat it for each one.",
      },
    },
    ignoreArgv: rejectPrototypeFlag,
  });
  const roots = argv.flags.root;
  if (
    argv._.length > 0 ||
    roots.length === 0 ||
    roots.some((root) => root.trim() === "")
  ) {
    process.stderr.write(`lint-skill-refs: bad arguments\n${USAGE}\n`);
    return 2;
  }
  const result = checkSkillRefs(roots, displayPath);
  if (result.isErr()) {
    process.stderr.write(`lint-skill-refs: ${result.error.message}\n`);
    return 2;
  }
  const report = result.value;
  for (const finding of report.findings) {
    process.stderr.write(
      `FAIL ${finding.path}:${finding.line} ${finding.ref} → ${finding.reason}\n`,
    );
  }
  const summary = `${report.documents} documents (${byKind(report.documentsByKind)}) in ${report.roots.length} root(s), ${report.references} references, ${report.definitions} rule ids defined [${Object.entries(
    report.definitionIds,
  )
    .map(([id, n]) => `${id}${n > 1 ? `×${n}` : ""}`)
    .join(" ")}]`;
  if (report.findings.length > 0) {
    process.stderr.write(
      `lint-skill-refs: ${report.findings.length} findings (${byKind(report.findingsByKind)}); ${summary}\n`,
    );
    return 1;
  }
  process.stdout.write(`PASS: ${summary}\n`);
  return 0;
}

process.exit(main());

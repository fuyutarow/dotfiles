// Stop-time rules over the final reply, shared by the Claude and Codex Stop adapters.
//
// Each adapter selects the reply text once and runs every rule here over it. A rule is a pure
// function of the reply, so a new rule is one entry in REPLY_RULES: no new hook process, no second
// transcript read, and one block that names every broken rule at once.
import { join } from "node:path";
import { errorMessage, Result } from "@dotfiles/shared/src/result.ts";
import { strAt } from "#root/narrow.ts";
import { classifyJapanesePrimary } from "@dotfiles/detect-japanese/src/classify.ts";

/** The language each vendor's replies must be in, from the one policy declaration
 * (reply-language.toml). An unreadable or incomplete policy is an Error: the adapter turns the
 * language rule off and keeps the others. */
export async function requiredReplyLanguage(
  vendor: "claude" | "codex",
): Promise<string | Error> {
  const read = await Result.tryPromise({
    try: async () =>
      Bun.TOML.parse(
        await Bun.file(join(import.meta.dir, "reply-language.toml")).text(),
      ),
    catch: (e: unknown) => e,
  });
  if (read.isErr()) return new Error(errorMessage(read.error));
  return (
    strAt(read.value, vendor, "language") ??
    new Error(`missing ${vendor}.language in reply-language.toml`)
  );
}

export const JAPANESE_REPLY_BLOCK_REASON =
  "直前の返答が日本語中心ではありません。日本語で書き直してください（コードや識別子は原文のままで構いません）。";

/** The final reply, and the reply language the owner requires (undefined when none applies). */
type Reply = {
  readonly text: string;
  readonly language: string | undefined;
};

/** A block reason when the rule is broken; audit fields are logged by the adapter, never shown. */
type RuleResult = {
  readonly block?: string;
  readonly audit?: Readonly<Record<string, string>>;
};

/** What a rule sees: the reply, and its prose (the text with code removed, computed once). */
type RuleInput = Reply & { readonly prose: string };

type ReplyRule = {
  readonly id: string;
  readonly check: (reply: RuleInput) => RuleResult;
};

// Fenced blocks (closed, or open to the end) and inline code spans: text there is literal source,
// so the notation rules below do not apply to it.
const FENCED_CODE =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gmu;
const INLINE_CODE = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;

function withoutCode(text: string): string {
  return text.replaceAll(FENCED_CODE, "").replaceAll(INLINE_CODE, "");
}

/** A rule that blocks with `reason` when `pattern` matches the reply's prose. */
function proseRule(id: string, pattern: RegExp, reason: string): ReplyRule {
  return {
    id,
    check: (reply) => (pattern.test(reply.prose) ? { block: reason } : {}),
  };
}

const language: ReplyRule = {
  id: "language",
  check: (reply) => {
    if (reply.language !== "japanese") return {};
    const c = classifyJapanesePrimary(reply.text);
    const audit = {
      classifier_outcome: c.outcome,
      classifier_reason: c.reason,
      classifier_scope: c.scope,
    };
    return c.outcome === "non-japanese"
      ? { block: JAPANESE_REPLY_BLOCK_REASON, audit }
      : { audit };
  },
};

export const MATH_DELIMITER_BLOCK_REASON =
  "数式を `\\(` `\\)` や `\\[` `\\]` で囲んでいます。インラインの数式は `$…$`、別行の数式は `$$…$$` に書き直してください（コードの中は対象外です）。";

// A \( … \) or \[ … \] pair. A doubled backslash is TeX's line break (`\\[4pt]` inside
// $$ … $$), not a delimiter.
const mathDelimiters = proseRule(
  "math-delimiters",
  /(?<!\\)\\\((?:[^\\]|\\(?!\)))*?\\\)|(?<!\\)\\\[(?:[^\\]|\\(?!\]))*?\\\]/u,
  MATH_DELIMITER_BLOCK_REASON,
);

export const CIRCLED_NUMBER_BLOCK_REASON =
  "丸で囲んだ数字は端末で崩れて表示されます。(1)、(2) のように括弧の数字に書き直してください（コードの中は対象外です）。";

// Circled, negative circled and double-circled digits/numbers: ①–⑳ U+2460–2473, ⓪ and ⓫–⓿
// U+24EA–24FF, ❶–➓ U+2776–2793, ㉑–㉟ U+3251–325F, ㊱–㊿ U+32B1–32BF.
const circledNumbers = proseRule(
  "circled-numbers",
  /[①-⑳⓪-⓿❶-➓㉑-㉟㊱-㊿]/u,
  CIRCLED_NUMBER_BLOCK_REASON,
);

const REPLY_RULES: readonly ReplyRule[] = [
  language,
  mathDelimiters,
  circledNumbers,
];

type ReplyVerdict = {
  /** The ids of the broken rules, in REPLY_RULES order; empty when the reply passes. */
  readonly broken: readonly string[];
  /** One block reason naming every broken rule, or undefined when the reply passes. */
  readonly reason: string | undefined;
  readonly audit: Readonly<Record<string, string>>;
};

/** Run every rule over one reply. */
export function checkReply(reply: Reply): ReplyVerdict {
  const broken: string[] = [];
  const reasons: string[] = [];
  const audit: Record<string, string> = {};
  const input = { ...reply, prose: withoutCode(reply.text) };
  for (const rule of REPLY_RULES) {
    const result = rule.check(input);
    Object.assign(audit, result.audit);
    if (result.block === undefined) continue;
    broken.push(rule.id);
    reasons.push(result.block);
  }
  return {
    broken,
    reason: reasons.length === 0 ? undefined : reasons.join("\n"),
    audit,
  };
}

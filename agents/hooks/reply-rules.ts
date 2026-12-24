// Stop-time rules over the final reply, shared by the Claude and Codex Stop adapters.
//
// Each adapter selects the reply text once and runs every rule here over it. A rule is a pure
// function of the reply, so a new rule is one entry in REPLY_RULES: no new hook process, no second
// transcript read, and one block that names every broken rule at once.
import { join } from "node:path";
import {
  errorMessage,
  Result,
  TaggedError,
} from "@dotfiles/shared/src/result.ts";
import { strAt } from "#root/narrow.ts";
import { classifyJapanesePrimary } from "@dotfiles/detect-japanese/src/classify.ts";

class ReplyLanguageUnread extends TaggedError("ReplyLanguageUnread")<{
  message: string;
}> {}

/** The language each vendor's replies must be in, from the one policy declaration
 * (reply-language.toml). An unreadable or incomplete policy is a refusal: the adapter turns the
 * language rule off and keeps the others. */
export async function requiredReplyLanguage(
  vendor: "claude" | "codex",
): Promise<Result<string, ReplyLanguageUnread>> {
  const read = await Result.tryPromise({
    try: async () =>
      Bun.TOML.parse(
        await Bun.file(join(import.meta.dir, "reply-language.toml")).text(),
      ),
    catch: (cause) => new ReplyLanguageUnread({ message: errorMessage(cause) }),
  });
  return read.andThen((policy) => {
    const language = strAt(policy, vendor, "language");
    return language === undefined
      ? Result.err(
          new ReplyLanguageUnread({
            message: `missing ${vendor}.language in reply-language.toml`,
          }),
        )
      : Result.ok(language);
  });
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

export const UNREVIEWED_NUMBERS_BLOCK_REASON =
  "検算の済んでいない内容について、数の表か、決定の依頼を出しています。「検算前」と添えても出さず、何を検算中かと、進んだか進んでいないかだけを書いてください。済んだ数だけの表なら、検算中の話と別の返答に分けてください。";

// A reply that calls part of its content unreviewed (検算前, 検算中) and still shows a table of
// quantities, or asks the owner to decide. A retraction names the withdrawn numbers at the start
// and passes. The rule reads the reply's own words: numbers presented with no such words are not
// caught.
const UNREVIEWED = /検算(?:前|中)|検算の(?:前|済む前)|未検算/u;
const QUANTITY_ROW =
  /^\s*\|.*[0-9][0-9.,]*\s*(?:[〜~–-]\s*[0-9.,]+\s*)?(?:%|％|倍|分の\s*[0-9]|[万億兆]|回|晩|秒|時間|GB|MB|KB|byte|bit|nat|token|個|行).*\|\s*$/gmu;
const DECISION_REQUEST =
  /決めていただ|お決めください|ご判断(?:ください|をお願い|いただ)|(?:認めて|使って|許して|進めて|採って)よいですか/u;
const RETRACTION = /取り下げ|誤りでした|否定され/u;
const RETRACTION_HEAD_CHARS = 200;

const unreviewedNumbers: ReplyRule = {
  id: "unreviewed-numbers",
  check: ({ prose }) => {
    if (!UNREVIEWED.test(prose)) return {};
    if (RETRACTION.test(prose.slice(0, RETRACTION_HEAD_CHARS))) return {};
    const rows = prose.match(QUANTITY_ROW)?.length ?? 0;
    return rows >= 2 || DECISION_REQUEST.test(prose)
      ? { block: UNREVIEWED_NUMBERS_BLOCK_REASON }
      : {};
  },
};

const REPLY_RULES: readonly ReplyRule[] = [
  language,
  mathDelimiters,
  circledNumbers,
  unreviewedNumbers,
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

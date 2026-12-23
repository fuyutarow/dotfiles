import { describe, expect, test } from "bun:test";
import {
  checkReply,
  CIRCLED_NUMBER_BLOCK_REASON,
  JAPANESE_REPLY_BLOCK_REASON,
  MATH_DELIMITER_BLOCK_REASON,
  UNREVIEWED_NUMBERS_BLOCK_REASON,
} from "#root/reply-rules.ts";

/** The rules a reply breaks when no reply language is required. */
const broken = (text: string) =>
  checkReply({ text, language: undefined }).broken;

describe("math-delimiters", () => {
  test.each([
    // The 2026-12-06 reply that asked for this rule.
    "利得は次のとおりです。\n\n  \\[\n  \\ln\\!\\Big(1+\\frac{m}{\\alpha+E}\\Big)\n  \\]\n",
    "\\(m\\) は見た回数です。",
    "前置き \\(\\alpha=\\tfrac12\\) のとき",
  ])("backslash delimiters outside code are flagged: %#", (text) => {
    expect(broken(text)).toStrictEqual(["math-delimiters"]);
  });

  test.each([
    "インラインは $m$、別行は $$\\ln(1+m)$$ です。",
    // TeX's line break inside dollar math is not a delimiter.
    "$$\n\\begin{aligned} a &= b \\\\[4pt] c &= d \\end{aligned}\n$$",
    // Code is literal source.
    "例：`\\(x\\)` と書くと MathJax が拾います。",
    "```latex\n\\[ x^2 \\]\n```",
    "~~~\n\\( y \\)\n~~~",
    // An unpaired opener is not math.
    "正規表現 \\( だけを書いた行",
    "数式はありません。",
  ])("dollar math, code and plain prose pass: %#", (text) => {
    expect(broken(text)).toStrictEqual([]);
  });
});

describe("circled-numbers", () => {
  test.each([
    // The 2026-12-07 reply that asked for this rule.
    "は①で、②は < これやめさせて。",
    "⑳ 番目",
    "❶ と ➓",
    "⓪ から ⓿",
    "㉑ と ㊿",
  ])("circled numbers outside code are flagged: %#", (text) => {
    expect(broken(text)).toStrictEqual(["circled-numbers"]);
  });

  test.each([
    "(1)、(2) のように書きます。",
    "1. 箇条書き\n2. 二つ目",
    "記号 ○ と ● と ◎ は数字ではありません。",
    "引用 `①` はコードです。",
    "```\n② を含む出力\n```",
  ])("parenthesized numbers, circle symbols and code pass: %#", (text) => {
    expect(broken(text)).toStrictEqual([]);
  });
});

describe("unreviewed-numbers", () => {
  test.each([
    // The 2026-12-11 08:45 reply: the table was wrong two minutes later.
    "r12 への当てはめは検算中です。\n\n| 火傷の回数 | 確率 |\n|---:|---:|\n| 1 回 | 1.2% |\n| 2 回 | 55% |\n| 3 回 | 99% |",
    // The 2026-12-11 08:48 reply: 21 times became 2 times by one declared value.
    "原因を絞る回数（検算中）\n\n| C の設定 | 回数 |\n|---|---:|\n| 今の値 | **約 21 回** |\n| 比較用の値 | **約 2 回** |",
    // The 2026-12-11 08:01 reply: a decision asked on a premise withdrawn two minutes later.
    "この節の数え上げは検算中です。大量の知識から多数の行を同時に引く形を、候補として認めてよいですか。",
  ])(
    "quantities or a decision request on unreviewed content are flagged: %#",
    (text) => {
      expect(broken(text)).toStrictEqual(["unreviewed-numbers"]);
    },
  );

  test.each([
    "fable の稿を検算中です。進んだ所はまだありません。",
    "「21 回が 2 回に減る」は誤りでした。取り下げます。\n\n| | 前 | 正しくは |\n|---|---|---|\n| 回数 | 2 回 | 12 回 |\n| 割合 | 5% | 74% |\n\n残りは検算中です。",
    "| 日 | 費用 |\n|---|---|\n| 1 | 20 秒 |\n| 2 | 30 秒 |",
    "試験は通りました。公開してよいか、ご判断ください。",
    "| 規則 | 例 |\n|---|---|\n| `検算前` | 2 回 |\n| 取り下げ | 3 回 |",
  ])(
    "a status, a retraction, reviewed tables and other requests pass: %#",
    (text) => {
      expect(broken(text)).toStrictEqual([]);
    },
  );
});

describe("checkReply", () => {
  test("a passing reply has no reason and carries the language audit", () => {
    const verdict = checkReply({
      text: "変更を確認しました。$m$ は回数です。",
      language: "japanese",
    });
    expect(verdict.reason).toBeUndefined();
    expect(verdict.broken).toStrictEqual([]);
    expect(verdict.audit["classifier_outcome"]).toBe("japanese-primary");
  });

  test("every broken rule is named in one reason, in rule order", () => {
    const verdict = checkReply({
      text: "① The gain is \\(\\ln 2\\) nats for one observation, as computed above.",
      language: "japanese",
    });
    expect(verdict.broken).toStrictEqual([
      "language",
      "math-delimiters",
      "circled-numbers",
    ]);
    expect(verdict.reason).toBe(
      [
        JAPANESE_REPLY_BLOCK_REASON,
        MATH_DELIMITER_BLOCK_REASON,
        CIRCLED_NUMBER_BLOCK_REASON,
      ].join("\n"),
    );
  });

  test.each([
    JAPANESE_REPLY_BLOCK_REASON,
    MATH_DELIMITER_BLOCK_REASON,
    CIRCLED_NUMBER_BLOCK_REASON,
    UNREVIEWED_NUMBERS_BLOCK_REASON,
  ])("a block reason quoted in a reply breaks no rule: %#", (reason) => {
    expect(
      checkReply({ text: reason, language: "japanese" }).broken,
    ).toStrictEqual([]);
  });

  test("with no required language, only the other rules run", () => {
    const verdict = checkReply({
      text: "The gain is \\(\\ln 2\\) nats.",
      language: undefined,
    });
    expect(verdict.broken).toStrictEqual(["math-delimiters"]);
    expect(verdict.audit).toStrictEqual({});
  });
});

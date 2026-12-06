import { describe, expect, test } from "bun:test";
import {
  checkReply,
  CIRCLED_NUMBER_BLOCK_REASON,
  JAPANESE_REPLY_BLOCK_REASON,
  MATH_DELIMITER_BLOCK_REASON,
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
    expect(broken(text)).toEqual(["math-delimiters"]);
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
    expect(broken(text)).toEqual([]);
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
    expect(broken(text)).toEqual(["circled-numbers"]);
  });

  test.each([
    "(1)、(2) のように書きます。",
    "1. 箇条書き\n2. 二つ目",
    "記号 ○ と ● と ◎ は数字ではありません。",
    "引用 `①` はコードです。",
    "```\n② を含む出力\n```",
  ])("parenthesized numbers, circle symbols and code pass: %#", (text) => {
    expect(broken(text)).toEqual([]);
  });
});

describe("checkReply", () => {
  test("a passing reply has no reason and carries the language audit", () => {
    const verdict = checkReply({
      text: "変更を確認しました。$m$ は回数です。",
      language: "japanese",
    });
    expect(verdict.reason).toBeUndefined();
    expect(verdict.broken).toEqual([]);
    expect(verdict.audit["classifier_outcome"]).toBe("japanese-primary");
  });

  test("every broken rule is named in one reason, in rule order", () => {
    const verdict = checkReply({
      text: "① The gain is \\(\\ln 2\\) nats for one observation, as computed above.",
      language: "japanese",
    });
    expect(verdict.broken).toEqual([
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
  ])("a block reason quoted in a reply breaks no rule: %#", (reason) => {
    expect(checkReply({ text: reason, language: "japanese" }).broken).toEqual(
      [],
    );
  });

  test("with no required language, only the other rules run", () => {
    const verdict = checkReply({
      text: "The gain is \\(\\ln 2\\) nats.",
      language: undefined,
    });
    expect(verdict.broken).toEqual(["math-delimiters"]);
    expect(verdict.audit).toEqual({});
  });
});

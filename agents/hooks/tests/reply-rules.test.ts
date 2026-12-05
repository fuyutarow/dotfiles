import { describe, expect, test } from "bun:test";
import {
  checkReply,
  JAPANESE_REPLY_BLOCK_REASON,
  MATH_DELIMITER_BLOCK_REASON,
  usesBackslashMath,
} from "#root/reply-rules.ts";

describe("math-delimiters", () => {
  test.each([
    // The 2026-12-06 reply that asked for this rule.
    "利得は次のとおりです。\n\n  \\[\n  \\ln\\!\\Big(1+\\frac{m}{\\alpha+E}\\Big)\n  \\]\n",
    "\\(m\\) は見た回数です。",
    "前置き \\(\\alpha=\\tfrac12\\) のとき",
  ])("backslash delimiters outside code are flagged: %#", (text) => {
    expect(usesBackslashMath(text)).toBe(true);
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
    expect(usesBackslashMath(text)).toBe(false);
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
      text: "The gain is \\(\\ln 2\\) nats for one observation, as computed above.",
      language: "japanese",
    });
    expect(verdict.broken).toEqual(["language", "math-delimiters"]);
    expect(verdict.reason).toBe(
      `${JAPANESE_REPLY_BLOCK_REASON}\n${MATH_DELIMITER_BLOCK_REASON}`,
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

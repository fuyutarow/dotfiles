import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

// What a deploy reads back from a host. Doctor findings never fail the deploy, but missing or failed proof is visible.
export const DOCTOR_TIMEOUT_S = 90;

export function doctorStep(begin: string, end: string): string {
  return ` && { printf '\\n${begin}_DOCTOR\\n'; DOCTOR_ONLY= timeout --kill-after=5s ${DOCTOR_TIMEOUT_S}s mise run doctor 2>&1; _land_doctor_status=$?; printf '\\n__LAND_DOCTOR_EXIT_%s__\\n${end}_DOCTOR\\n' "$_land_doctor_status"; true; }`;
}

export function doctorReport(output: string | undefined): {
  pass: number;
  fail: number;
  lines: string[];
  status: string;
} {
  const text = output ?? "";
  const rows = text
    .split("\n")
    .map((line) => line.replace(/^\[[^\]]+\]\s*/u, ""));
  const lines = rows.filter((line) => /^FAIL\s/u.test(line));
  // The final RESULT is authoritative; nested tasks may print earlier summaries.
  const final = rows.findLast((line) => line.includes("RESULT:")) ?? "";
  const summary =
    /RESULT:.*?\bFAIL (\d+) · WARN \d+ · PASS (\d+) · SKIP \d+/u.exec(final);
  const exit = /__LAND_DOCTOR_EXIT_(\d+)__/u.exec(text)?.[1];
  const pass = Number(summary?.[2] ?? 0);
  let fail = Number(summary?.[1] ?? lines.length);
  // An execution/protocol error is one extra failed proof, rather than zero "healthy" findings.
  if (summary === null || exit === undefined || Number(exit) > 1) {
    fail++;
    const detail =
      exit === "124"
        ? `timeout after ${DOCTOR_TIMEOUT_S}s`
        : `missing/incomplete report (exit ${exit ?? "unknown"})`;
    lines.push(`FAIL doctor: ${detail}`);
  } else if (exit === "1" && fail === 0) {
    fail++;
    lines.push("FAIL doctor: exited 1 without a FAIL finding");
  }
  return {
    pass,
    fail,
    lines,
    status: fail === 0 ? "ok" : `ok (doctor FAIL ${fail})`,
  };
}

/** Paths another writer has uncommitted, for which the host refused to render its home files. */
export function foreignWip(output: string): string[] | undefined {
  for (const line of output.split("\n")) {
    const marker = line.indexOf("DOTFILES_RENDER_REFUSAL_V1=");
    if (marker < 0) continue;
    const decoded = jsonOf(
      z.strictObject({
        reason: z.literal("foreign-wip"),
        paths: z.array(z.string().min(1)).min(1),
      }),
    ).safeParse(line.slice(marker + "DOTFILES_RENDER_REFUSAL_V1=".length));
    if (decoded.success) return decoded.data.paths;
  }
  return undefined;
}

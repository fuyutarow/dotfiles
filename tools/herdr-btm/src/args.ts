import { typeFlag } from "type-flag";
import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";

/** A wrapper flag reached btmp; the message names it for the caller. */
class UnexpectedWrapperFlag extends TaggedError("UnexpectedWrapperFlag")<{
  message: string;
}> {}

// argv-forwarding: btm
export function btmpArgs(): Result<string[], UnexpectedWrapperFlag> {
  const args = process.argv.slice(2);
  // No wrapper flags: ignore downstream flags before type-flag assigns them,
  // including --__proto__. Forward the original tokens, spacing and -- unchanged.
  const parsed = typeFlag({}, [...args], { ignore: () => true });
  if (Object.keys(parsed.unknownFlags).length > 0)
    return Result.err(
      new UnexpectedWrapperFlag({ message: "btmp: unexpected wrapper flag" }),
    );
  return Result.ok(args);
}

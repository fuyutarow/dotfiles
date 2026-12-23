// What rr refuses. Each operation declares its tagged class beside itself (UGP-1); a caller that has
// to tell refusals apart reads `_tag`, and the message is what gets printed.
import { errorMessage } from "@dotfiles/shared/src/result.ts";
import type { ExecutableMissing } from "#src/child.ts";
import type { GitHeadUnread } from "#src/git-head.ts";
import type { DbMappingRefused } from "#src/ccc-db-dir.ts";
import type { KnnSearchFailed } from "#src/knn-path-search.ts";
import type { IndexPlanRefused } from "#src/index-plan.ts";
import type {
  EmbedderSettingsUnreadable,
  ManifestWriteFailed,
} from "#src/index-basis.ts";
import type {
  AutoReindexFailed,
  IndexRequestFailed,
  FreshnessUnread,
  IndexRunFailed,
  IndexInitRefused,
  IndexRefused,
  IndexStatusFailed,
} from "#src/ccc-index.ts";
import type {
  RetrievalConfigInvalid,
  CccInterpreterMissing,
  CatalogFailed,
  RecallFailed,
  DefinitionFailed,
} from "#src/definitions.ts";
import type {
  UsageRefused,
  RootRefused,
  SearchFailed,
} from "#src/repo-retrieve.ts";

export type RrFailure =
  | ExecutableMissing
  | GitHeadUnread
  | DbMappingRefused
  | KnnSearchFailed
  | IndexPlanRefused
  | EmbedderSettingsUnreadable
  | ManifestWriteFailed
  | AutoReindexFailed
  | IndexRequestFailed
  | FreshnessUnread
  | IndexRunFailed
  | IndexInitRefused
  | IndexRefused
  | IndexStatusFailed
  | RetrievalConfigInvalid
  | CccInterpreterMissing
  | CatalogFailed
  | RecallFailed
  | DefinitionFailed
  | UsageRefused
  | RootRefused
  | SearchFailed;

// A `catch` for Result.try / Result.tryPromise that keeps the raw cause.
export const failedAs =
  <E>(Failure: new (fields: { message: string; cause: unknown }) => E) =>
  (cause: unknown): E =>
    new Failure({ message: errorMessage(cause), cause });

// The Goal Kernel's refusals. Each class is one refusal a caller can tell apart by its tag. `message`
// is the text printed to the operator (`GK_<CODE>: …`), so every surface keeps the same words; the
// code prefix is part of that text. A refusal reaches the screen and the exit code through
// `message`, never through `String(error)`.
import { TaggedError } from "@dotfiles/shared/src/result.ts";

/** Input does not match the schema of the Goal contract, decision, authority or run record it is read as. */
export class SchemaRefused extends TaggedError("SchemaRefused")<{
  message: string;
}> {}

/** A decision names an id that the Goal or the run already records. */
export class DecisionDuplicate extends TaggedError("DecisionDuplicate")<{
  message: string;
}> {}

/** A decision names a parent that is unknown or recorded later. */
export class DecisionParentUnknown extends TaggedError(
  "DecisionParentUnknown",
)<{ message: string }> {}

/** A Goal version does not follow from the digest it claims to supersede. */
export class GoalLineageRefused extends TaggedError("GoalLineageRefused")<{
  message: string;
}> {}

/** A state file or directory is not private, or is a link, so it is not trusted. */
export class StatePermissionsRefused extends TaggedError(
  "StatePermissionsRefused",
)<{ message: string }> {}

/** Another writer holds the lock this operation needs; the operator must inspect it. */
export class StateLocked extends TaggedError("StateLocked")<{
  message: string;
}> {}

/** A state record is missing, unreadable or has fields the kernel does not accept. */
export class StateInvalid extends TaggedError("StateInvalid")<{
  message: string;
}> {}

/** A stored digest does not match the content it covers. */
export class IntegrityRefused extends TaggedError("IntegrityRefused")<{
  message: string;
}> {}

/** config.json does not match the installed Goal Kernel policy. */
export class ConfigMismatch extends TaggedError("ConfigMismatch")<{
  message: string;
}> {}

/** A Goal version already exists with a different digest. */
export class GoalVersionConflict extends TaggedError("GoalVersionConflict")<{
  message: string;
}> {}

/** A run id is not in the form the kernel issues. */
export class RunIdInvalid extends TaggedError("RunIdInvalid")<{
  message: string;
}> {}

/** A hook payload lacks a field the event needs. */
export class HookPayloadRefused extends TaggedError("HookPayloadRefused")<{
  message: string;
}> {}

/** A transcript is not a regular file, or is larger than the kernel reads. */
export class TranscriptRefused extends TaggedError("TranscriptRefused")<{
  message: string;
}> {}

/** A file, directory or library call failed; `message` is the failure's own text. */
export class OperationFailed extends TaggedError("OperationFailed")<{
  message: string;
}> {}

export type GoalKernelRefusal =
  | SchemaRefused
  | DecisionDuplicate
  | DecisionParentUnknown
  | GoalLineageRefused
  | StatePermissionsRefused
  | StateLocked
  | StateInvalid
  | IntegrityRefused
  | ConfigMismatch
  | GoalVersionConflict
  | RunIdInvalid
  | HookPayloadRefused
  | TranscriptRefused
  | OperationFailed;

export const schemaRefused = (text: string) =>
  new SchemaRefused({ message: `GK_SCHEMA: ${text}` });
export const decisionDuplicate = (text: string) =>
  new DecisionDuplicate({ message: `GK_DECISION_DUPLICATE: ${text}` });
export const decisionParentUnknown = (text: string) =>
  new DecisionParentUnknown({ message: `GK_DECISION_PARENT: ${text}` });
export const goalLineageRefused = (text: string) =>
  new GoalLineageRefused({ message: `GK_GOAL_LINEAGE: ${text}` });
export const statePermissionsRefused = (text: string) =>
  new StatePermissionsRefused({ message: `GK_STATE_PERMISSIONS: ${text}` });
export const stateLocked = (text: string) =>
  new StateLocked({ message: `GK_BUSY: ${text}` });
export const stateInvalid = (text: string) =>
  new StateInvalid({ message: `GK_STATE: ${text}` });
export const integrityRefused = (text: string) =>
  new IntegrityRefused({ message: `GK_INTEGRITY: ${text}` });
export const configMismatch = (text: string) =>
  new ConfigMismatch({ message: `GK_CONFIG: ${text}` });
export const goalVersionConflict = (text: string) =>
  new GoalVersionConflict({ message: `GK_GOAL_VERSION_CONFLICT: ${text}` });
export const runIdInvalid = (text: string) =>
  new RunIdInvalid({ message: `GK_RUN_ID: ${text}` });
export const hookPayloadRefused = (text: string) =>
  new HookPayloadRefused({ message: `GK_HOOK_PAYLOAD: ${text}` });
export const transcriptRefused = (text: string) =>
  new TranscriptRefused({ message: `GK_TRANSCRIPT: ${text}` });

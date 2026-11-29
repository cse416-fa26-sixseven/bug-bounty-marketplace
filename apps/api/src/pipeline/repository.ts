import type {
  AnalysisStatus,
  Contract,
  Finding,
  FindingSeverity,
  FindingSource,
  FindingStatus,
  FindingStatusHistoryEntry,
  PoCSubmission,
  SandboxStatus,
} from "@bbm/shared";

export type JobKind = "analysis" | "sandbox";
export type JobStatus = "queued" | "running" | "done" | "failed";

/** A job the API hands to the Python worker. Rows start as `queued`. */
export interface NewJob {
  id: string;
  kind: JobKind;
  /** Contract id for analysis jobs, PoC id for sandbox jobs. */
  subjectId: string;
  createdAt: string;
}

/** A finding as stored. The worker writes these; the API maps them onto the
 * shared `Finding` schema, adding the contract's active claim. */
export interface FindingRecord {
  id: string;
  contractId: string;
  severity: FindingSeverity;
  slitherDetector: string;
  slitherConfidence: string;
  rawOutput: unknown;
  rawOutputReference: string;
  llmExplanation: string;
  /** "auditor" when llmExplanation is the reporting auditor's description. */
  explanationSource: "llm" | "slither" | "auditor";
  status: FindingStatus;
  statusHistory: FindingStatusHistoryEntry[];
  isFalsePositive: boolean;
  challengeWindowExpiresAt: string | null;
  createdAt: string;
  source: FindingSource;
  /** Set (with reportedByAuditorId) only for auditor-reported findings. */
  title: string | null;
  reportedByAuditorId: string | null;
  /** The developer's note; null (with its timestamp) when there is none. */
  developerNote: string | null;
  developerNoteUpdatedAt: string | null;
}

export interface NewAuditorFindingRecord {
  /** The auditor-reported finding, already Submitted. */
  finding: FindingRecord;
  /** The PoC proving it; poc.auditorId is the reporting auditor. */
  poc: PoCSubmission;
  job: NewJob;
  /** ISO timestamp the claim is checked against. */
  now: string;
}

export interface NewPocRecord {
  poc: PoCSubmission;
  job: NewJob;
  findingId: string;
  /** ISO timestamp recorded in the finding's status history. */
  now: string;
}

/** Findings, PoC submissions and job status. Contract rows (and claims) live
 * in ContractRepository. */
export interface PipelineRepository {
  /** Ordered Critical → Informational, then oldest first. */
  listFindings(contractId: string, now: Date): Promise<Finding[]>;
  findFinding(id: string, now: Date): Promise<(Finding & { contract: Contract }) | null>;
  /** The finding's raw Slither detector entry, or null if the finding is unknown. */
  getRawOutput(findingId: string): Promise<unknown | null>;
  /** Status of the contract's latest analysis job, or null if it has none. */
  getAnalysisStatus(contractId: string): Promise<AnalysisStatus | null>;
  /** Moves a Flagged finding to Submitted and queues its PoC for the sandbox,
   * atomically, if `poc.auditorId` still holds the contract's claim at `now`
   * and the claim's stake lock is in place: held ("locked"), or never taken
   * (no chain, or claim locks off). A claim whose lock is pending, being
   * released or released takes no submission, since the finding's
   * verification and payout need the stake the lock holds. Otherwise writes
   * nothing and returns "no_claim" (claim missing, expired, someone else's,
   * or without its lock) or "not_flagged" (finding no longer Flagged). */
  submitPoc(record: NewPocRecord): Promise<"ok" | "not_flagged" | "no_claim">;
  /** Inserts an auditor-reported finding (already Submitted), its PoC and the
   * sandbox job, atomically, if `poc.auditorId` still holds the finding's
   * contract claim at `now` with its stake lock in place (as for submitPoc).
   * Otherwise writes nothing and returns "no_claim". */
  submitAuditorFinding(record: NewAuditorFindingRecord): Promise<"ok" | "no_claim">;
  /** Stores a sandbox verdict on a submitted PoC. Throws if the PoC is unknown. */
  recordVerdict(pocId: string, sandboxStatus: SandboxStatus): Promise<void>;
  /** Decided PoCs (Passed/Failed) whose verdict the API has not applied yet
   * and whose finding is still Submitted, oldest first. Leaves out a Passed
   * verdict while another finding on its contract is Verified or Disputed:
   * BountyEscrow holds that one's verification, so the verdict could only be
   * deferred, and listing it would let such verdicts fill every batch. */
  listUnappliedVerdicts(limit: number): Promise<UnappliedVerdict[]>;
  /** Marks a PoC's verdict as applied through chain actions. */
  markVerdictApplied(pocId: string, at: Date): Promise<void>;
  /** Flagged → Rejected with isFalsePositive, atomically. "not_flagged" when
   * the finding has moved on, "not_found" when it does not exist. */
  markFalsePositive(findingId: string, changedAt: string): Promise<"ok" | "not_flagged" | "not_found">;
  /** Sets the developer's note on a finding (null clears it, and its
   * timestamp). Returns false when the finding does not exist. */
  setDeveloperNote(findingId: string, note: string | null, updatedAt: string): Promise<boolean>;
  /** The finding's most recent PoC submission, or null. */
  findLatestPoc(findingId: string): Promise<PoCSubmission | null>;
}

export interface UnappliedVerdict {
  pocId: string;
  findingId: string;
  verdict: "Passed" | "Failed";
}

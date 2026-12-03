import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import type { Hash } from "viem";
import type { FindingStatus, PoCSubmission } from "@bbm/shared";
import { MemoryContractRepository } from "../contracts/memory-repository.js";
import { PgContractRepository } from "../contracts/pg-repository.js";
import type { ContractRepository } from "../contracts/repository.js";
import { runMigrations } from "../db/migrate.js";
import { MemoryPipelineRepository, MemoryStore } from "../pipeline/memory-repository.js";
import { PgPipelineRepository } from "../pipeline/pg-repository.js";
import type { FindingRecord, NewJob, PipelineRepository } from "../pipeline/repository.js";
import { InvalidTransitionError } from "../status/transitions.js";
import { makeAuditorFinding, makeContract, makeFinding } from "../testing/repository-suite.js";
import type { ChainActionStore } from "./action-store.js";
import { createChainActions } from "./actions.js";
import type { AuditorStakingPort } from "./auditor-staking.js";
import { MemoryChainActionStore } from "./memory-action-store.js";
import { PgChainActionStore } from "./pg-action-store.js";

// Postgres runs only with DATABASE_URL set, like the other pg suites.
const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl }) : undefined;
const createdContracts: string[] = [];

beforeAll(async () => {
  if (pool) await runMigrations(pool);
});

afterAll(async () => {
  if (pool && createdContracts.length > 0) {
    await pool.query(
      `DELETE FROM jobs WHERE subject_id = ANY($1)
          OR subject_id IN (SELECT p.id FROM poc_submissions p JOIN findings f ON f.id = p.finding_id
                             WHERE f.contract_id = ANY($1))`,
      [createdContracts],
    );
    await pool.query(
      "DELETE FROM poc_submissions WHERE finding_id IN (SELECT id FROM findings WHERE contract_id = ANY($1))",
      [createdContracts],
    );
    await pool.query("DELETE FROM findings WHERE contract_id = ANY($1)", [createdContracts]);
    await pool.query("DELETE FROM contracts WHERE id = ANY($1)", [createdContracts]);
    await pool.query("DELETE FROM bounties WHERE contract_id = ANY($1)", [createdContracts]);
  }
  await pool?.end();
});

interface Harness {
  store: ChainActionStore;
  contracts: ContractRepository;
  pipeline: PipelineRepository;
  seed(record: FindingRecord): Promise<void>;
  seedPoc(findingId: string, auditorId: string): Promise<void>;
  /** Claims the contract until `expiresAt`, with no lock state. */
  claim(contractId: string, auditorId: string, expiresAt: Date): Promise<void>;
  /** Claims the contract until `expiresAt` and takes the claim to "locked". */
  claimLocked(contractId: string, auditorId: string, expiresAt: Date): Promise<void>;
  finding(id: string): Promise<{ status: FindingStatus; history: number; window: string | null }>;
}

const WINDOW_SECONDS = 60;
const HASH = `0x${"ab".repeat(32)}` as Hash;
const AT = "2026-10-20T12:00:00.000Z";

let pocCount = 0;
function pocId() {
  pocCount += 1;
  return `poc_${process.pid}_${Date.now()}_${pocCount}`;
}

async function lock(store: ChainActionStore, contractId: string, auditorId: string) {
  expect(await store.markClaimLocking(contractId, auditorId, 0n)).toBe(true);
  expect(await store.markClaimLocked(contractId, auditorId)).toBe(true);
}

/** A PoC by `auditorId` and its sandbox job, as the routes build them. */
function pocFor(findingId: string, auditorId: string): { poc: PoCSubmission; job: NewJob } {
  const id = pocId();
  return {
    poc: {
      id,
      findingId,
      auditorId,
      testFileReference: `pocs/${id}/x.t.sol`,
      submittedAt: AT,
      sandboxStatus: "Pending",
      sandboxLog: null,
    },
    job: { id: `job_${id}`, kind: "sandbox", subjectId: id, createdAt: AT },
  };
}

type ClaimLockState = "none" | "locking" | "locked" | "unlocking" | "released";

/** A contract with one Flagged finding, claimed by a new auditor until
 * `expiresAt`, with the claim's stake lock taken to `lockState`. */
async function claimedWithLock(h: Harness, lockState: ClaimLockState, expiresAt: Date) {
  const auditor = `0x${randomBytes(20).toString("hex")}`;
  const record = makeContract();
  await h.contracts.insertContract(record);
  const contractId = record.contract.id;
  const finding = makeFinding(contractId);
  await h.seed(finding);
  await h.claim(contractId, auditor, expiresAt);
  if (lockState !== "none") {
    expect(await h.store.markClaimLocking(contractId, auditor, 0n)).toBe(true);
  }
  if (lockState === "locked" || lockState === "unlocking" || lockState === "released") {
    expect(await h.store.markClaimLocked(contractId, auditor)).toBe(true);
  }
  if (lockState === "unlocking" || lockState === "released") {
    expect(await h.store.takeClaimUnlock(contractId, {})).toBe(auditor);
  }
  if (lockState === "released") await h.store.markClaimReleased(contractId, auditor);
  return { contractId, auditor, findingId: finding.id };
}

function memoryHarness(): Harness {
  const mem = new MemoryStore();
  const store = new MemoryChainActionStore(mem, { challengeWindowSeconds: WINDOW_SECONDS });
  const contracts = new MemoryContractRepository(mem);
  return {
    store,
    contracts,
    pipeline: new MemoryPipelineRepository(mem),
    seed: async (record) => {
      mem.findings.set(record.id, structuredClone(record));
    },
    seedPoc: async (findingId, auditorId) => {
      const id = pocId();
      mem.pocs.set(id, {
        id,
        findingId,
        auditorId,
        testFileReference: `pocs/${id}/x.t.sol`,
        submittedAt: AT,
        sandboxStatus: "Pending",
        sandboxLog: null,
      });
    },
    claim: async (contractId, auditorId, expiresAt) => {
      const claimed = await contracts.claimContract(contractId, auditorId, expiresAt, new Date(AT));
      expect(claimed.ok).toBe(true);
    },
    claimLocked: async (contractId, auditorId, expiresAt) => {
      const claimed = await contracts.claimContract(contractId, auditorId, expiresAt, new Date(AT));
      expect(claimed.ok).toBe(true);
      await lock(store, contractId, auditorId);
    },
    finding: async (id) => {
      const r = mem.findings.get(id)!;
      return { status: r.status, history: r.statusHistory.length, window: r.challengeWindowExpiresAt };
    },
  };
}

function pgHarness(): Harness {
  const db = pool as Pool;
  const repo = new PgContractRepository(db);
  const pipeline = new PgPipelineRepository(db);
  const store = new PgChainActionStore(db, { challengeWindowSeconds: WINDOW_SECONDS });
  return {
    store,
    pipeline,
    contracts: {
      ...repo,
      insertContract: async (record) => {
        createdContracts.push(record.contract.id);
        await repo.insertContract(record);
      },
      findContractById: (id, now) => repo.findContractById(id, now),
    } as ContractRepository,
    seed: async (f) => {
      await db.query(
        `INSERT INTO findings (id, contract_id, severity, slither_detector, slither_confidence, raw_output,
           raw_output_reference, llm_explanation, explanation_source, status, status_history,
           is_false_positive, challenge_window_expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          f.id, f.contractId, f.severity, f.slitherDetector, f.slitherConfidence,
          JSON.stringify(f.rawOutput), f.rawOutputReference, f.llmExplanation, f.explanationSource,
          f.status, JSON.stringify(f.statusHistory), f.isFalsePositive, f.challengeWindowExpiresAt,
          f.createdAt,
        ],
      );
    },
    seedPoc: async (findingId, auditorId) => {
      const id = pocId();
      await db.query(
        `INSERT INTO poc_submissions (id, finding_id, auditor_id, test_file_reference, submitted_at, sandbox_status)
         VALUES ($1, $2, $3, $4, $5, 'Pending')`,
        [id, findingId, auditorId, `pocs/${id}/x.t.sol`, AT],
      );
    },
    claim: async (contractId, auditorId, expiresAt) => {
      const claimed = await repo.claimContract(contractId, auditorId, expiresAt, new Date(AT));
      expect(claimed.ok).toBe(true);
    },
    claimLocked: async (contractId, auditorId, expiresAt) => {
      const claimed = await repo.claimContract(contractId, auditorId, expiresAt, new Date(AT));
      expect(claimed.ok).toBe(true);
      await lock(store, contractId, auditorId);
    },
    finding: async (id) => {
      const found = await pipeline.findFinding(id, new Date());
      return {
        status: found!.status,
        history: found!.statusHistory.length,
        window: found!.challengeWindowExpiresAt,
      };
    },
  };
}

for (const [name, make, skip] of [
  ["Memory", memoryHarness, false],
  ["Postgres", pgHarness, !pool],
] as const) {
  describe.skipIf(skip)(`${name} ChainActionStore status writes`, () => {
    const h = skip ? (undefined as unknown as Harness) : make();

    async function seeded(status: FindingStatus) {
      const record = makeContract();
      await h.contracts.insertContract(record);
      const finding = makeFinding(record.contract.id, {
        status,
        statusHistory: [{ status, changedAt: AT }],
      });
      await h.seed(finding);
      return { contractId: record.contract.id, findingId: finding.id };
    }

    it("Verified sets the challenge window from the change time", async () => {
      const { findingId } = await seeded("Submitted");
      await h.store.setFindingStatus(findingId, "Verified", AT);
      const f = await h.finding(findingId);
      expect(f.status).toBe("Verified");
      expect(f.window).toBe(new Date(Date.parse(AT) + WINDOW_SECONDS * 1000).toISOString());
    });

    it("Disputed to Verified opens a new challenge window", async () => {
      const { findingId } = await seeded("Disputed");
      const later = "2026-10-20T13:00:00.000Z";
      await h.store.setFindingStatus(findingId, "Verified", later);
      expect((await h.finding(findingId)).window).toBe(
        new Date(Date.parse(later) + WINDOW_SECONDS * 1000).toISOString(),
      );
    });

    it("writing Verified again leaves the window unchanged", async () => {
      const { findingId } = await seeded("Submitted");
      await h.store.setFindingStatus(findingId, "Verified", AT);
      await h.store.setFindingStatus(findingId, "Verified", "2026-10-20T15:00:00.000Z");
      expect((await h.finding(findingId)).window).toBe(
        new Date(Date.parse(AT) + WINDOW_SECONDS * 1000).toISOString(),
      );
    });

    it("Paid resolves the finding's contract", async () => {
      const { contractId, findingId } = await seeded("Verified");
      await h.store.setFindingStatus(findingId, "Paid", AT);
      expect((await h.finding(findingId)).status).toBe("Paid");
      expect((await h.contracts.findContractById(contractId))?.status).toBe("Resolved");
    });

    it("writing the current status again is a no-op", async () => {
      const { findingId } = await seeded("Verified");
      await h.store.setFindingStatus(findingId, "Disputed", AT);
      await h.store.setFindingStatus(findingId, "Disputed", AT);
      const f = await h.finding(findingId);
      expect(f.status).toBe("Disputed");
      expect(f.history).toBe(2);
    });

    it("an illegal move throws InvalidTransitionError and changes nothing", async () => {
      const { findingId } = await seeded("Paid");
      await expect(h.store.setFindingStatus(findingId, "Disputed", AT)).rejects.toBeInstanceOf(
        InvalidTransitionError,
      );
      expect((await h.finding(findingId)).status).toBe("Paid");
    });
  });
}

for (const [name, make, skip] of [
  ["Memory", memoryHarness, false],
  ["Postgres", pgHarness, !pool],
] as const) {
  describe.skipIf(skip)(`${name} ChainActionStore expired claim locks`, () => {
    const h = skip ? (undefined as unknown as Harness) : make();
    // An auditor holds one claim at a time, so each case gets its own.
    let auditors = 0;
    function newAuditor() {
      auditors += 1;
      const tail = `${process.pid}${Date.now()}${auditors}`.slice(-40).padStart(40, "a");
      return `0x${tail.replace(/a/g, "A")}`;
    }
    const EXPIRES = new Date(Date.parse(AT) + 60_000);
    const AFTER = new Date(EXPIRES.getTime() + 1);

    /** A contract claimed and locked by a fresh auditor until EXPIRES, with one
     * finding in `status` carrying a PoC by `pocAuditor`. */
    async function lockedWith(status: FindingStatus, pocAuditor?: (auditor: string) => string) {
      const auditor = newAuditor();
      const record = makeContract();
      await h.contracts.insertContract(record);
      const contractId = record.contract.id;
      const finding = makeFinding(contractId, { status, statusHistory: [{ status, changedAt: AT }] });
      await h.seed(finding);
      await h.seedPoc(finding.id, pocAuditor ? pocAuditor(auditor) : auditor);
      await h.claimLocked(contractId, auditor, EXPIRES);
      return { contractId, auditor, findingId: finding.id };
    }

    /** Another finding on the contract in `status`, with a PoC by `auditor`. */
    async function addFinding(contractId: string, auditor: string, status: FindingStatus) {
      const finding = makeFinding(contractId, { status, statusHistory: [{ status, changedAt: AT }] });
      await h.seed(finding);
      await h.seedPoc(finding.id, auditor);
      return finding.id;
    }

    async function listed(contractId: string) {
      return (await h.store.listExpiredLockedClaims(AFTER, contractId)).map((c) => c.contractId);
    }

    it.each(["Submitted", "Verified", "Disputed"] as const)(
      "keeps the lock of an expired claim backing a %s finding",
      async (status) => {
        const { contractId } = await lockedWith(status);
        expect(await listed(contractId)).toEqual([]);
        await expect(h.store.takeClaimUnlock(contractId, { expiredBy: AFTER })).resolves.toBeNull();
      },
    );

    it.each(["Flagged", "Rejected", "Paid"] as const)(
      "releases the lock of an expired claim whose finding is %s",
      async (status) => {
        const { contractId, auditor } = await lockedWith(status);
        expect(await listed(contractId)).toEqual([contractId]);
        await expect(h.store.takeClaimUnlock(contractId, { expiredBy: AFTER })).resolves.toBe(auditor);
      },
    );

    it("keeps the lock while the auditor's own reported finding awaits its verdict", async () => {
      // An auditor-reported finding is a normal findings row with the
      // reporter's PoC, created through submitAuditorFinding, so it counts.
      const auditor = newAuditor();
      const record = makeContract();
      await h.contracts.insertContract(record);
      const contractId = record.contract.id;
      await h.claimLocked(contractId, auditor, EXPIRES);
      const finding = makeAuditorFinding(contractId, auditor);
      const id = pocId();
      expect(
        await h.pipeline.submitAuditorFinding({
          finding,
          poc: {
            id,
            findingId: finding.id,
            auditorId: auditor,
            testFileReference: `pocs/${id}/x.t.sol`,
            submittedAt: AT,
            sandboxStatus: "Pending",
            sandboxLog: null,
          },
          job: { id: `job_${id}`, kind: "sandbox", subjectId: id, createdAt: AT },
          now: AT,
        }),
      ).toBe("ok");
      expect(await listed(contractId)).toEqual([]);
      await expect(h.store.takeClaimUnlock(contractId, { expiredBy: AFTER })).resolves.toBeNull();
      // Settling it (e.g. a Failed verdict) releases the lock.
      await expect(
        h.store.takeClaimUnlock(contractId, { auditorId: auditor, settling: finding.id }),
      ).resolves.toBe(auditor);
    });

    it("matches the PoC auditor case-insensitively", async () => {
      const { contractId } = await lockedWith("Verified", (auditor) => auditor.toLowerCase());
      expect(await listed(contractId)).toEqual([]);
    });

    it("ignores another auditor's pending finding on the contract", async () => {
      const { contractId } = await lockedWith("Verified", () => newAuditor());
      expect(await listed(contractId)).toEqual([contractId]);
    });

    it("still unlocks a pending finding's claim when no expiry is given", async () => {
      // Verdict and dispute paths unlock by auditor, not by expiry.
      const { contractId, auditor } = await lockedWith("Submitted");
      await expect(h.store.takeClaimUnlock(contractId, { auditorId: auditor })).resolves.toBe(auditor);
    });

    it.each(["Submitted", "Verified", "Disputed"] as const)(
      "settling one finding keeps the lock while the auditor's other finding on the contract is %s",
      async (other) => {
        // A Failed verdict or a lost dispute on one finding must not free the
        // stake another finding's verification or payout still needs.
        const { contractId, auditor, findingId } = await lockedWith("Submitted");
        await addFinding(contractId, auditor, other);
        await expect(
          h.store.takeClaimUnlock(contractId, { auditorId: auditor, settling: findingId }),
        ).resolves.toBeNull();
      },
    );

    it("settling the auditor's only pending finding releases the lock", async () => {
      const { contractId, auditor, findingId } = await lockedWith("Submitted");
      await addFinding(contractId, auditor, "Rejected");
      await addFinding(contractId, newAuditor(), "Verified"); // someone else's
      await expect(
        h.store.takeClaimUnlock(contractId, { auditorId: auditor, settling: findingId }),
      ).resolves.toBe(auditor);
    });

    it("settling with an expiry (a Failed verdict) keeps the lock until the claim has expired", async () => {
      // While the claim runs the auditor may submit again on it, and that
      // finding's verification needs the stake.
      const { contractId, auditor, findingId } = await lockedWith("Submitted");
      await expect(
        h.store.takeClaimUnlock(contractId, { auditorId: auditor, settling: findingId, expiredBy: new Date(AT) }),
      ).resolves.toBeNull();
      await expect(
        h.store.takeClaimUnlock(contractId, { auditorId: auditor, settling: findingId, expiredBy: AFTER }),
      ).resolves.toBe(auditor);
    });

    it("a cancelled or refunded bounty releases the lock of a finding still awaiting its verdict", async () => {
      // The finding is Submitted with the sandbox verdict pending, so nothing
      // is on-chain yet. Once the bounty is closed, a Passed verdict cannot be
      // recorded (BountyNotOpen) and the finding never leaves Submitted: only
      // the close can release this lock.
      const { contractId, auditor } = await lockedWith("Submitted");
      const auditorStaking = {
        stakeOf: vi.fn(async () => 0n),
        reputation: vi.fn(async () => 0n),
        activeSubmissions: vi.fn(async () => 1n),
        lockSubmission: vi.fn(async () => HASH),
        unlockSubmission: vi.fn(async () => HASH),
      } satisfies AuditorStakingPort;
      const actions = createChainActions({ store: h.store, auditorStaking, claimLockEnabled: true });

      // The expiry sweep keeps it, however late it runs ...
      await expect(actions.releaseExpiredLocks(new Date(8.64e15), contractId)).resolves.toBe(0);
      expect(auditorStaking.unlockSubmission).not.toHaveBeenCalled();
      // ... but closing the bounty releases it, once.
      await expect(actions.releaseClaimLock(contractId)).resolves.toBe(true);
      await expect(actions.releaseClaimLock(contractId)).resolves.toBe(false);
      expect(auditorStaking.unlockSubmission).toHaveBeenCalledTimes(1);
      expect(auditorStaking.unlockSubmission).toHaveBeenCalledWith(auditor);
      await expect(h.store.findUnlockingClaims(contractId)).resolves.toEqual([]);
    });
  });
}

// A PoC or reported finding needs the claim's stake lock behind it: unlocked,
// the auditor could withdraw and BountyEscrow would refuse the verification
// (AuditorNotEligible), leaving the finding Submitted for good. So a claim
// takes submissions only while its lock is held, or when it never had one.
for (const [name, make, skip] of [
  ["Memory", memoryHarness, false],
  ["Postgres", pgHarness, !pool],
] as const) {
  describe.skipIf(skip)(`${name} submissions and the claim's stake lock`, () => {
    const h = skip ? (undefined as unknown as Harness) : make();
    // The claim itself is active throughout: only the lock state differs.
    const EXPIRES = new Date(Date.parse(AT) + 60_000);
    const AFTER = new Date(EXPIRES.getTime() + 1);

    it.each(["none", "locked"] as const)(
      "accepts a PoC and a reported finding when the claim's lock is %s",
      async (lockState) => {
        const { contractId, auditor, findingId } = await claimedWithLock(h, lockState, EXPIRES);

        expect(await h.pipeline.submitPoc({ ...pocFor(findingId, auditor), findingId, now: AT })).toBe("ok");
        expect((await h.finding(findingId)).status).toBe("Submitted");
        const reported = makeAuditorFinding(contractId, auditor);
        expect(
          await h.pipeline.submitAuditorFinding({
            ...pocFor(reported.id, auditor),
            finding: reported,
            now: AT,
          }),
        ).toBe("ok");
        expect((await h.finding(reported.id)).status).toBe("Submitted");
      },
    );

    it.each(["locking", "unlocking", "released"] as const)(
      "refuses a PoC and a reported finding when the claim's lock is %s, writing nothing",
      async (lockState) => {
        const { contractId, auditor, findingId } = await claimedWithLock(h, lockState, EXPIRES);
        // The claim is still the auditor's and has not expired.
        expect((await h.contracts.findContractById(contractId, new Date(AT)))?.status).toBe("Claimed");

        const submission = pocFor(findingId, auditor);
        expect(await h.pipeline.submitPoc({ ...submission, findingId, now: AT })).toBe("no_claim");
        expect((await h.finding(findingId)).status).toBe("Flagged");
        expect(await h.pipeline.findLatestPoc(findingId)).toBeNull();

        const reported = makeAuditorFinding(contractId, auditor);
        expect(
          await h.pipeline.submitAuditorFinding({
            ...pocFor(reported.id, auditor),
            finding: reported,
            now: AT,
          }),
        ).toBe("no_claim");
        expect(await h.pipeline.findFinding(reported.id, new Date(AT))).toBeNull();
        expect(await h.pipeline.findLatestPoc(reported.id)).toBeNull();
      },
    );

    it("keeps the lock of a claim that took a PoC before it expired, and refuses one after the sweep took it", async () => {
      // Submission first: the expiry sweep then finds the pending finding.
      const first = await claimedWithLock(h, "locked", EXPIRES);
      expect(
        await h.pipeline.submitPoc({ ...pocFor(first.findingId, first.auditor), findingId: first.findingId, now: AT }),
      ).toBe("ok");
      await expect(h.store.takeClaimUnlock(first.contractId, { expiredBy: AFTER })).resolves.toBeNull();

      // Sweep first: a PoC carrying a time from before the expiry (the route
      // reads the clock before its stake check and upload) is refused.
      const second = await claimedWithLock(h, "locked", EXPIRES);
      await expect(h.store.takeClaimUnlock(second.contractId, { expiredBy: AFTER })).resolves.toBe(second.auditor);
      expect(
        await h.pipeline.submitPoc({
          ...pocFor(second.findingId, second.auditor),
          findingId: second.findingId,
          now: AT,
        }),
      ).toBe("no_claim");
      expect((await h.finding(second.findingId)).status).toBe("Flagged");
    });
  });
}

// Two connections on one contract row. The in-memory repositories cannot
// interleave like this, so these run against Postgres only. Each holds one
// side's transaction open by hand, starts the other side through the
// repository, and commits only after the other side has had time to block.
describe.skipIf(!pool)("Postgres claim unlocks and submissions in flight on one contract", () => {
  const h = pool ? pgHarness() : (undefined as unknown as Harness);
  const db = pool as Pool;
  const EXPIRES = new Date(Date.parse(AT) + 60_000);
  const AFTER = new Date(EXPIRES.getTime() + 1);
  /** Long enough for a query just sent on another connection to reach its row lock. */
  const blocked = () => new Promise((resolve) => setTimeout(resolve, 300));

  /** Runs `during` with a transaction held open by `statements`, then commits. */
  async function whileHolding<T>(
    statements: Array<[string, unknown[]]>,
    during: () => Promise<T>,
  ): Promise<T> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      for (const [text, values] of statements) await client.query(text, values);
      const pending = during();
      // Not awaited yet: it must be waiting on the row lock held above.
      pending.catch(() => undefined);
      await blocked();
      await client.query("COMMIT");
      return await pending;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  it("an expiry unlock waits for a submission in flight, then keeps the lock for its finding", async () => {
    const { contractId, auditor, findingId } = await claimedWithLock(h, "locked", EXPIRES);
    const { poc } = pocFor(findingId, auditor);

    // The statements submitPoc runs, left uncommitted while the sweep arrives.
    const taken = await whileHolding(
      [
        ["SELECT 1 FROM contracts WHERE id = $1 FOR SHARE", [contractId]],
        ["UPDATE findings SET status = 'Submitted' WHERE id = $1 AND status = 'Flagged'", [findingId]],
        [
          `INSERT INTO poc_submissions (id, finding_id, auditor_id, test_file_reference, submitted_at, sandbox_status)
           VALUES ($1, $2, $3, $4, $5, 'Pending')`,
          [poc.id, findingId, auditor, poc.testFileReference, AT],
        ],
      ],
      () => h.store.takeClaimUnlock(contractId, { auditorId: auditor, expiredBy: AFTER }),
    );

    expect(taken).toBeNull();
    expect((await h.finding(findingId)).status).toBe("Submitted");
    await expect(h.store.findUnlockingClaims(contractId)).resolves.toEqual([]);
    await expect(h.store.listExpiredLockedClaims(AFTER, contractId)).resolves.toEqual([]);
  });

  it("a PoC waits for an unlock in flight, then is refused", async () => {
    const { contractId, auditor, findingId } = await claimedWithLock(h, "locked", EXPIRES);

    // The statements takeClaimUnlock runs, left uncommitted while the PoC arrives.
    const outcome = await whileHolding(
      [
        ["SELECT 1 FROM contracts WHERE id = $1 FOR UPDATE", [contractId]],
        ["UPDATE contracts SET claim_lock_status = 'unlocking' WHERE id = $1", [contractId]],
      ],
      () => h.pipeline.submitPoc({ ...pocFor(findingId, auditor), findingId, now: AT }),
    );

    expect(outcome).toBe("no_claim");
    expect((await h.finding(findingId)).status).toBe("Flagged");
    expect(await h.pipeline.findLatestPoc(findingId)).toBeNull();
  });

  it("a reported finding waits for an unlock in flight, then is refused", async () => {
    const { contractId, auditor } = await claimedWithLock(h, "locked", EXPIRES);
    const reported = makeAuditorFinding(contractId, auditor);

    const outcome = await whileHolding(
      [
        ["SELECT 1 FROM contracts WHERE id = $1 FOR UPDATE", [contractId]],
        ["UPDATE contracts SET claim_lock_status = 'unlocking' WHERE id = $1", [contractId]],
      ],
      () =>
        h.pipeline.submitAuditorFinding({ ...pocFor(reported.id, auditor), finding: reported, now: AT }),
    );

    expect(outcome).toBe("no_claim");
    expect(await h.pipeline.findFinding(reported.id, new Date(AT))).toBeNull();
  });
});

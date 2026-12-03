import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Address, Hash } from "viem";
import {
  AnalysisStatusSchema,
  AUDITOR_FINDING_DESCRIPTION_MAX_LENGTH,
  AUDITOR_FINDING_TITLE_MAX_LENGTH,
  AuditorFindingReportSchema,
  ContractSchema,
  FindingSchema,
  PoCSubmissionSchema,
  POC_SOURCE_MAX_BYTES,
} from "@bbm/shared";
import { buildApp } from "../app.js";
import { StakeBelowRequiredError, type AuditorStakingPort } from "../chain/auditor-staking.js";
import { createChainActions, type ChainActions } from "../chain/actions.js";
import { MemoryChainActionStore } from "../chain/memory-action-store.js";
import { MemoryContractRepository } from "../contracts/memory-repository.js";
import { MemorySourceStorage } from "../contracts/storage.js";
import { multipartBody } from "../testing/http.js";
import { makeContract, makeFinding, markAnalysed } from "../testing/repository-suite.js";
import { MemoryPipelineRepository, MemoryStore } from "./memory-repository.js";
import { FixedVerdictSource } from "./verdict-source.js";

const T0 = new Date("2026-10-20T12:00:00.000Z");
const CLAIM_WINDOW_SECONDS = 600;
const developerAddress = "0x1234567890123456789012345678901234567890";
const auditorWallet = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const poc = Buffer.from('import "../src/Vault.sol";\ncontract PoC {}\n');

interface SetupOptions {
  verdicts?: FixedVerdictSource;
  /** Fake AuditorStaking reader. Omit to run with no chain configured. */
  stakeOf?: (auditor: string) => Promise<bigint>;
}

function setup(options: SetupOptions = {}) {
  const store = new MemoryStore();
  const storage = new MemorySourceStorage();
  const clock = { now: T0 };
  const app = buildApp({
    repository: new MemoryContractRepository(store),
    pipeline: new MemoryPipelineRepository(store),
    storage,
    config: { claimWindowSeconds: CLAIM_WINDOW_SECONDS, now: () => clock.now },
    verdicts: options.verdicts,
    stakeReader: options.stakeOf ? { stakeOf: options.stakeOf } : null,
  });
  const advance = (seconds: number) => {
    clock.now = new Date(clock.now.getTime() + seconds * 1000);
  };
  /** Seeds a contract; its analysis is finished unless `analysed` is false. */
  async function seedContract(overrides: Parameters<typeof makeContract>[0] = {}, analysed = true) {
    const record = makeContract(overrides);
    await new MemoryContractRepository(store).insertContract(record);
    if (analysed) markAnalysed(store, record.contract.id);
    return record;
  }
  function seedFinding(contractId: string, overrides: Parameters<typeof makeFinding>[1] = {}) {
    const finding = makeFinding(contractId, overrides);
    store.findings.set(finding.id, finding);
    return finding;
  }
  function claim(contractId: string, auditorId = "auditor_1") {
    return app.inject({
      method: "POST",
      url: "/api/auditor/claim",
      payload: { contractId, auditorId },
    });
  }
  function submitPoc(fields: Record<string, string>, file?: { name: string; content: Buffer }) {
    const body = multipartBody(fields, file);
    return app.inject({ method: "POST", url: "/api/auditor/poc", ...body });
  }
  function reportFinding(fields: Record<string, string>, file?: { name: string; content: Buffer }) {
    const body = multipartBody(fields, file);
    return app.inject({ method: "POST", url: "/api/auditor/findings", ...body });
  }
  return { app, store, storage, advance, seedContract, seedFinding, claim, submitPoc, reportFinding };
}

// Without a chain, every PoC or finding upload warns that the stake check was
// skipped (most tests here run that way). The warning is expected, so it is
// kept out of the test output; any other warning fails the test.
const STAKE_CHECK_SKIPPED = /^POST \/api\/auditor\/(poc|findings): stake check skipped for \S+, no chain configured$/;
let consoleWarn: MockInstance<typeof console.warn>;
beforeEach(() => {
  consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  const unexpected = consoleWarn.mock.calls.filter(([message]) => !STAKE_CHECK_SKIPPED.test(String(message)));
  consoleWarn.mockRestore();
  expect(unexpected).toEqual([]);
});

describe("GET /api/contracts", () => {
  it("lists only the given developer's contracts", async () => {
    const { app, seedContract } = setup();
    const mine = await seedContract({ developerAddress });
    await seedContract({ developerAddress: "0x9999999999999999999999999999999999999999" });
    const response = await app.inject({
      url: `/api/contracts?developerAddress=${developerAddress}`,
    });
    expect(response.statusCode).toBe(200);
    const listed = ContractSchema.array().parse(response.json());
    expect(listed.map((c) => c.id)).toEqual([mine.contract.id]);
  });

  it("rejects a malformed address with 400", async () => {
    const { app } = setup();
    const response = await app.inject({ url: "/api/contracts?developerAddress=bad" });
    expect(response.statusCode).toBe(400);
  });
});

describe("GET /api/contracts/:id/findings", () => {
  it("returns schema-valid findings for the contract", async () => {
    const { app, seedContract, seedFinding } = setup();
    const { contract } = await seedContract();
    seedFinding(contract.id);
    const response = await app.inject({ url: `/api/contracts/${contract.id}/findings` });
    expect(response.statusCode).toBe(200);
    expect(FindingSchema.array().parse(response.json())).toHaveLength(1);
  });

  it("returns 404 for an unknown contract", async () => {
    const { app } = setup();
    expect((await app.inject({ url: "/api/contracts/contract_missing/findings" })).statusCode).toBe(
      404,
    );
  });
});

describe("GET /api/contracts/:id/analysis", () => {
  it("is Queued right after the contract is submitted", async () => {
    const { app } = setup();
    const body = multipartBody(
      {
        developerAddress,
        bountyAmount: "1",
        currency: "ETH",
        deadline: "2030-01-01T00:00:00.000Z",
      },
      { name: "Vault.sol", content: Buffer.from("pragma solidity ^0.8.19;\ncontract Vault {}\n") },
    );
    const created = await app.inject({ method: "POST", url: "/api/contracts", ...body });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;
    const response = await app.inject({ url: `/api/contracts/${id}/analysis` });
    expect(response.statusCode).toBe(200);
    expect(AnalysisStatusSchema.parse(response.json())).toMatchObject({
      status: "Queued",
      findingCount: 0,
    });
  });

  it("returns 404 for an unknown contract", async () => {
    const { app } = setup();
    expect((await app.inject({ url: "/api/contracts/contract_missing/analysis" })).statusCode).toBe(
      404,
    );
  });
});

describe("GET /api/findings/:id/raw", () => {
  it("returns the stored Slither detector JSON", async () => {
    const { app, seedContract, seedFinding } = setup();
    const { contract } = await seedContract();
    const finding = seedFinding(contract.id, {
      rawOutput: { check: "reentrancy-eth", elements: [] },
    });
    const response = await app.inject({ url: finding.rawOutputReference });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ check: "reentrancy-eth", elements: [] });
  });

  it("returns 404 for an unknown finding", async () => {
    const { app } = setup();
    expect((await app.inject({ url: "/api/findings/finding_missing/raw" })).statusCode).toBe(404);
  });
});

describe("GET /api/auditor/queue", () => {
  it("sorts by bounty, largest first", async () => {
    const { app, seedContract, store } = setup();
    const small = await seedContract();
    const big = await seedContract();
    store.bounties.get(big.bounty.id)!.amount = "9000000000000000000";
    const response = await app.inject({ url: "/api/auditor/queue?sort=bounty" });
    expect(response.statusCode).toBe(200);
    const ids = (response.json() as Array<{ id: string }>).map((c) => c.id);
    expect(ids).toEqual([big.contract.id, small.contract.id]);
  });

  it("sorts by newest first", async () => {
    const { app, seedContract } = setup();
    const older = await seedContract({ createdAt: "2026-10-01T00:00:00.000Z" });
    const newer = await seedContract({ createdAt: "2026-10-02T00:00:00.000Z" });
    const response = await app.inject({ url: "/api/auditor/queue?sort=newest" });
    expect((response.json() as Array<{ id: string }>).map((c) => c.id)).toEqual([
      newer.contract.id,
      older.contract.id,
    ]);
  });

  it("lists only contracts whose analysis is done", async () => {
    const { app, seedContract, store } = setup();
    const done = await seedContract();
    const pending = await seedContract({}, false);
    const failed = await seedContract({}, false);
    store.jobs.get(failed.analysisJob.id)!.status = "failed";

    const ids = ((await app.inject({ url: "/api/auditor/queue" })).json() as Array<{ id: string }>).map((c) => c.id);
    expect(ids).toEqual([done.contract.id]);
    expect(ids).not.toContain(pending.contract.id);
  });

  it("rejects an unknown sort with 400", async () => {
    const { app } = setup();
    expect((await app.inject({ url: "/api/auditor/queue?sort=bad" })).statusCode).toBe(400);
  });
});

describe("POST /api/auditor/claim", () => {
  it("refuses a contract whose analysis is not done with 409, and an unknown one with 404", async () => {
    const { seedContract, claim, store } = setup();
    const running = await seedContract({}, false);
    const failed = await seedContract({}, false);
    store.jobs.get(failed.analysisJob.id)!.status = "failed";

    for (const { contract } of [running, failed]) {
      const response = await claim(contract.id, "auditor_1");
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "analysis not finished" });
      expect(store.contracts.get(contract.id)?.contract.status).toBe("Open");
    }
    expect((await claim("contract_missing", "auditor_1")).statusCode).toBe(404);
  });

  it("claims once, conflicts for a second auditor, then reopens after the claim window", async () => {
    const { seedContract, claim, advance } = setup();
    const { contract } = await seedContract();

    const first = await claim(contract.id, "auditor_1");
    expect(first.statusCode).toBe(200);
    expect(ContractSchema.parse(first.json()).status).toBe("Claimed");

    const second = await claim(contract.id, "auditor_2");
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: `Contract ${contract.id} is not open to claim` });

    advance(CLAIM_WINDOW_SECONDS);
    expect((await claim(contract.id, "auditor_2")).statusCode).toBe(200);
  });

  it("requires contractId and auditorId", async () => {
    const { app } = setup();
    const response = await app.inject({ method: "POST", url: "/api/auditor/claim", payload: {} });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "contractId and auditorId are required" });
  });

  it("returns 404 for an unknown contract", async () => {
    const { claim } = setup();
    expect((await claim("contract_missing")).statusCode).toBe(404);
  });
});

describe("POST /api/auditor/poc", () => {
  async function claimedFinding(ctx: ReturnType<typeof setup>) {
    const { contract } = await ctx.seedContract();
    const finding = ctx.seedFinding(contract.id);
    await ctx.claim(contract.id, "auditor_1");
    return finding;
  }

  it("stores the PoC, marks the finding Submitted, and queues the sandbox", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);

    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );

    expect(response.statusCode).toBe(201);
    const created = PoCSubmissionSchema.parse(response.json());
    expect(created).toMatchObject({
      findingId: finding.id,
      auditorId: "auditor_1",
      sandboxStatus: "Pending",
    });
    const sha = createHash("sha256").update(poc).digest("hex");
    expect(created.testFileReference).toBe(`pocs/${created.id}/${sha}.t.sol`);
    expect(await ctx.storage.get(created.testFileReference)).toEqual(poc);
    expect(ctx.store.findings.get(finding.id)?.status).toBe("Submitted");
    expect(
      [...ctx.store.jobs.values()].some((j) => j.kind === "sandbox" && j.subjectId === created.id),
    ).toBe(true);
  });

  it("rejects a non-.t.sol filename with 400", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.sol", content: poc },
    );
    expect(response.statusCode).toBe(400);
  });

  it("rejects a file over the limit with 413", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: Buffer.alloc(POC_SOURCE_MAX_BYTES + 1, 0x61) },
    );
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: "PoC file exceeds the 100 KB limit" });
  });

  it("requires findingId, auditorId and file", async () => {
    const ctx = setup();
    const response = await ctx.submitPoc({ findingId: "finding_x" });
    expect(response.statusCode).toBe(400);
  });

  it("returns 404 for an unknown finding", async () => {
    const ctx = setup();
    const response = await ctx.submitPoc(
      { findingId: "finding_missing", auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(404);
  });

  it("returns 403 when the auditor holds no claim", async () => {
    const ctx = setup();
    const { contract } = await ctx.seedContract();
    const finding = ctx.seedFinding(contract.id);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "You do not hold an active claim on this contract" });
  });

  it("returns 403 when another auditor holds the claim", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_2" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(403);
  });

  it("returns 403 once the claim has expired", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);
    ctx.advance(CLAIM_WINDOW_SECONDS);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(403);
  });

  it("returns 409 when the finding is no longer Flagged", async () => {
    const ctx = setup();
    const finding = await claimedFinding(ctx);
    const first = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(first.statusCode).toBe(201);
    const second = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "Finding is not Flagged" });
  });
});

describe("POST /api/auditor/claim with an on-chain lock", () => {
  const AUDITOR_A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
  const AUDITOR_B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
  const LOCK_HASH = `0x${"cd".repeat(32)}` as Hash;

  function chainSetup(
    lockImpl: (auditor: Address) => Promise<Hash> = async () => LOCK_HASH,
    stakeImpl: (auditor: Address) => Promise<bigint> = async () => 100_000_000_000_000_000n,
  ) {
    const store = new MemoryStore();
    const repository = new MemoryContractRepository(store);
    const clock = { now: T0 };
    // Keeps the lock count the way AuditorStaking does, since the chain actions
    // read it before each unlock.
    let active = 0n;
    const lock = vi.fn(async (auditor: Address) => {
      const hash = await lockImpl(auditor);
      active += 1n;
      return hash;
    });
    const unlock = vi.fn(async () => {
      active -= 1n;
      return LOCK_HASH;
    });
    const stakeOf = vi.fn(stakeImpl);
    const auditorStaking: AuditorStakingPort = {
      stakeOf,
      reputation: vi.fn(),
      activeSubmissions: vi.fn(async () => active),
      lockSubmission: lock,
      unlockSubmission: unlock,
    };
    const actionStore = new MemoryChainActionStore(store);
    const chainActions = createChainActions({
      store: actionStore,
      auditorStaking,
      claimLockEnabled: true,
      now: () => clock.now,
    });
    const app = buildApp({
      repository,
      pipeline: new MemoryPipelineRepository(store),
      storage: new MemorySourceStorage(),
      config: { claimWindowSeconds: CLAIM_WINDOW_SECONDS, now: () => clock.now },
      chainActions,
      // index.ts passes the same AuditorStaking port as the stake reader.
      stakeReader: auditorStaking,
    });
    const seedContract = async () => {
      const record = makeContract();
      await repository.insertContract(record);
      markAnalysed(store, record.contract.id);
      return record.contract;
    };
    const claim = (contractId: string, auditorId: string) =>
      app.inject({ method: "POST", url: "/api/auditor/claim", payload: { contractId, auditorId } });
    const queue = () => app.inject({ method: "GET", url: "/api/auditor/queue" });
    const advance = (seconds: number) => {
      clock.now = new Date(clock.now.getTime() + seconds * 1000);
    };
    const now = () => clock.now;
    return {
      app,
      store,
      repository,
      actionStore,
      chainActions,
      lock,
      unlock,
      stakeOf,
      seedContract,
      claim,
      queue,
      advance,
      now,
    };
  }

  it("rejects a wallet with zero stake with 403, before any lock or claim", async () => {
    const { seedContract, store, repository, claim, lock, unlock, stakeOf } = chainSetup(undefined, async () => 0n);
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(stakeOf).toHaveBeenCalledWith(AUDITOR_A);
    expect(lock).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
    expect((await repository.findContractById(contract.id, T0))?.status).toBe("Open");
    expect(store.contracts.get(contract.id)?.claimedByAuditorId ?? null).toBeNull();
  });

  it("rejects a stake one wei below the requirement with 403 and no lock", async () => {
    const { seedContract, repository, claim, lock } = chainSetup(undefined, async () => 99_999_999_999_999_999n);
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(403);
    expect(lock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
  });

  it("claims and locks with a stake equal to the requirement", async () => {
    const { seedContract, claim, lock, stakeOf } = chainSetup();
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(200);
    expect(stakeOf).toHaveBeenCalledWith(AUDITOR_A);
    expect(lock).toHaveBeenCalledWith(AUDITOR_A);
  });

  it("fails like the PoC gate (500) when the stake read fails, with no lock or claim", async () => {
    const { seedContract, repository, claim, lock } = chainSetup(undefined, async () => {
      throw new Error("rpc unavailable");
    });
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(500);
    expect(lock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
  });

  it("answers 403 like the gate and releases the claim when the contract refuses the lock for stake", async () => {
    // Race: the gate reads the requirement, then the wallet withdraws before
    // the lock is sent. AuditorStaking.lockSubmission reverts StakeBelowRequired.
    const { seedContract, repository, claim, lock, unlock, queue } = chainSetup(async (auditor) => {
      throw new StakeBelowRequiredError(auditor, 0n);
    });
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(lock).toHaveBeenCalledWith(AUDITOR_A);
    // Nothing was locked, so nothing is unlocked.
    expect(unlock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
    expect((await repository.findContractById(contract.id, T0))?.status).toBe("Open");
    expect((await queue()).json().map((c: { id: string }) => c.id)).toContain(contract.id);
  });

  it("answers 403 when the lock is mined and reverts and the stake now reads below the requirement", async () => {
    // The withdraw lands between the gas estimate and the lock being mined:
    // the receipt says reverted without a reason, so the stake is read again.
    let reads = 0;
    const { seedContract, repository, claim, unlock, stakeOf } = chainSetup(
      async () => {
        throw new Error("AuditorStaking.lockSubmission reverted in 0xabc");
      },
      async () => (reads++ === 0 ? 100_000_000_000_000_000n : 0n),
    );
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(stakeOf).toHaveBeenCalledTimes(2);
    expect(unlock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
  });

  it("answers 502 when the lock fails and the stake re-read fails too", async () => {
    let reads = 0;
    const { seedContract, repository, claim } = chainSetup(
      async () => {
        throw new Error("rpc unavailable");
      },
      async () => {
        if (reads++ === 0) return 100_000_000_000_000_000n;
        throw new Error("rpc unavailable");
      },
    );
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(502);
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
  });

  it("releases the lock and the claim with 403 when a contract without the stake check locks an emptied wallet", async () => {
    // An AuditorStaking deployed before lockSubmission checked the stake: the
    // gate reads the requirement, the wallet withdraws, and the lock still
    // lands. The re-read after the lock sees 0.
    let reads = 0;
    const { seedContract, repository, claim, lock, unlock, stakeOf, queue } = chainSetup(undefined, async () =>
      reads++ === 0 ? 100_000_000_000_000_000n : 0n,
    );
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(stakeOf).toHaveBeenCalledTimes(2);
    expect(lock).toHaveBeenCalledWith(AUDITOR_A);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledWith(AUDITOR_A);
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
    expect((await repository.findContractById(contract.id, T0))?.status).toBe("Open");
    // The contract is claimable again: it is back in the queue.
    expect((await queue()).json().map((c: { id: string }) => c.id)).toContain(contract.id);
  });

  it("keeps the claim when the stake re-read after the lock fails", async () => {
    let reads = 0;
    const { seedContract, repository, claim, unlock } = chainSetup(undefined, async () => {
      if (reads++ === 0) return 100_000_000_000_000_000n;
      throw new Error("rpc unavailable");
    });
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(200);
    expect(unlock).not.toHaveBeenCalled();
    expect((await repository.findActiveClaim(contract.id, T0))?.auditorId).toBe(AUDITOR_A);
  });

  it("does not let a zero-stake wallet block a staked auditor", async () => {
    const { seedContract, claim, lock } = chainSetup(undefined, async (auditor) =>
      auditor === AUDITOR_A ? 0n : 100_000_000_000_000_000n,
    );
    const contract = await seedContract();

    expect((await claim(contract.id, AUDITOR_A)).statusCode).toBe(403);
    const staked = await claim(contract.id, AUDITOR_B);
    expect(staked.statusCode).toBe(200);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledWith(AUDITOR_B);
  });

  it("locks the auditor's stake after a successful claim", async () => {
    const { seedContract, claim, lock } = chainSetup();
    const contract = await seedContract();

    const response = await claim(contract.id, AUDITOR_A);
    expect(response.statusCode).toBe(200);
    expect(ContractSchema.parse(response.json()).status).toBe("Claimed");
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledWith(AUDITOR_A);
  });

  it("returns 409 and does not lock when the contract is not open", async () => {
    const { seedContract, claim, lock } = chainSetup();
    const contract = await seedContract();
    await claim(contract.id, AUDITOR_A);
    lock.mockClear();

    const second = await claim(contract.id, AUDITOR_B);
    expect(second.statusCode).toBe(409);
    expect(lock).not.toHaveBeenCalled();
  });

  it("returns 409 when the auditor already holds another claim, and does not lock", async () => {
    const { seedContract, claim, lock } = chainSetup();
    const first = await seedContract();
    const second = await seedContract();
    expect((await claim(first.id, AUDITOR_A)).statusCode).toBe(200);
    lock.mockClear();

    const response = await claim(second.id, AUDITOR_A);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "auditor already holds an active claim" });
    expect(lock).not.toHaveBeenCalled();
  });

  it("returns 502, releases the claim and does not apply it when the lock fails", async () => {
    const { seedContract, repository, claim, lock } = chainSetup(async (auditor) => {
      if (auditor === AUDITOR_A) throw new Error("rpc unavailable");
      return LOCK_HASH;
    });
    const contract = await seedContract();

    const failed = await claim(contract.id, AUDITOR_A);
    expect(failed.statusCode).toBe(502);
    expect(lock).toHaveBeenCalledWith(AUDITOR_A);
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
    expect((await repository.findContractById(contract.id, T0))?.status).toBe("Open");

    // The contract is open again, so another auditor can claim it.
    const retry = await claim(contract.id, AUDITOR_B);
    expect(retry.statusCode).toBe(200);
    expect(lock).toHaveBeenLastCalledWith(AUDITOR_B);
  });

  it("rejects a non-address auditorId before claiming, so no lock is sent", async () => {
    const { seedContract, repository, claim, lock, stakeOf } = chainSetup();
    const contract = await seedContract();

    const response = await claim(contract.id, "auditor_1");
    expect(response.statusCode).toBe(400);
    expect(stakeOf).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(await repository.findActiveClaim(contract.id, T0)).toBeNull();
  });

  it("releases a lapsed lock once, on the first queue read after expiry", async () => {
    const { seedContract, claim, lock, unlock, queue, advance } = chainSetup();
    const contract = await seedContract();
    await claim(contract.id, AUDITOR_A);
    expect(lock).toHaveBeenCalledTimes(1);

    advance(CLAIM_WINDOW_SECONDS + 1);
    expect((await queue()).statusCode).toBe(200);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledWith(AUDITOR_A);

    await queue();
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it("releases the lapsed lock before a new claim replaces it", async () => {
    const { seedContract, claim, lock, unlock, advance } = chainSetup();
    const contract = await seedContract();
    await claim(contract.id, AUDITOR_A);

    advance(CLAIM_WINDOW_SECONDS + 1);
    const second = await claim(contract.id, AUDITOR_B);
    expect(second.statusCode).toBe(200);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledWith(AUDITOR_A);
    expect(lock).toHaveBeenLastCalledWith(AUDITOR_B);
  });

  it("skips the lock entirely when no chain is configured", async () => {
    const ctx = setup();
    const { contract } = await ctx.seedContract();
    // Without a port the route never reaches for the chain, so a plain
    // non-address auditor id still claims.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await ctx.claim(contract.id, "auditor_1");
      expect(response.statusCode).toBe(200);
      // No chain: claiming is unchanged, so there is no stake check to log.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // A submission needs the claim's stake lock: once the lock is being released
  // or is gone, the auditor could withdraw before the verdict, and
  // BountyEscrow.recordVerification would then revert AuditorNotEligible on
  // every pass, leaving the finding Submitted forever.
  describe("submissions once the claim's stake lock is no longer held", () => {
    type Ctx = ReturnType<typeof chainSetup>;

    function seedFlagged(ctx: Ctx, contractId: string) {
      const finding = makeFinding(contractId);
      ctx.store.findings.set(finding.id, finding);
      return finding;
    }
    const submitPoc = (ctx: Ctx, findingId: string, auditorId: string) =>
      ctx.app.inject({
        method: "POST",
        url: "/api/auditor/poc",
        ...multipartBody({ findingId, auditorId }, { name: "Exploit.t.sol", content: poc }),
      });
    const reportFinding = (ctx: Ctx, contractId: string, auditorId: string) =>
      ctx.app.inject({
        method: "POST",
        url: "/api/auditor/findings",
        ...multipartBody(
          { contractId, auditorId, title: "Missed bug", severity: "High", description: "Drains the vault." },
          { name: "Exploit.t.sol", content: poc },
        ),
      });
    const NO_CLAIM = { error: "You do not hold an active claim on this contract" };
    const STAKE = 100_000_000_000_000_000n;
    /** Findings on the contract that still need the auditor's stake. */
    const pendingFindings = (ctx: Ctx, contractId: string) =>
      [...ctx.store.findings.values()].filter(
        (f) => f.contractId === contractId && ["Submitted", "Verified", "Disputed"].includes(f.status),
      );
    /** The next stake read (the submission's stake gate) takes long enough
     * for the claim to lapse and the expiry sweep to release its lock. */
    function sweepDuringNextStakeRead(ctx: Ctx) {
      ctx.stakeOf.mockImplementationOnce(async () => {
        ctx.advance(2);
        expect(await ctx.chainActions.releaseExpiredLocks(ctx.now())).toBe(1);
        return STAKE;
      });
    }

    it("accepts a PoC and a reported finding while the claim's lock is held", async () => {
      const ctx = chainSetup();
      const contract = await ctx.seedContract();
      const finding = seedFlagged(ctx, contract.id);
      await ctx.claim(contract.id, AUDITOR_A);

      expect((await submitPoc(ctx, finding.id, AUDITOR_A)).statusCode).toBe(201);
      expect((await reportFinding(ctx, contract.id, AUDITOR_A)).statusCode).toBe(201);
      expect(ctx.store.findings.get(finding.id)?.status).toBe("Submitted");
      expect(pendingFindings(ctx, contract.id)).toHaveLength(2);
      expect(ctx.unlock).not.toHaveBeenCalled();
    });

    it("refuses a PoC whose claim lapsed and was swept while the request was in flight", async () => {
      const ctx = chainSetup();
      const contract = await ctx.seedContract();
      const finding = seedFlagged(ctx, contract.id);
      await ctx.claim(contract.id, AUDITOR_A);

      // The request arrives one second before the claim expires. While it
      // waits on the stake read, the claim lapses and the expiry sweep (the
      // keeper, or a queue read) releases the lock.
      ctx.advance(CLAIM_WINDOW_SECONDS - 1);
      sweepDuringNextStakeRead(ctx);
      const response = await submitPoc(ctx, finding.id, AUDITOR_A);

      expect(ctx.unlock).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual(NO_CLAIM);
      expect(ctx.store.findings.get(finding.id)?.status).toBe("Flagged");
      expect(ctx.store.pocs.size).toBe(0);
      expect(pendingFindings(ctx, contract.id)).toEqual([]);
    });

    it("refuses a reported finding whose claim lapsed and was swept while the request was in flight", async () => {
      const ctx = chainSetup();
      const contract = await ctx.seedContract();
      await ctx.claim(contract.id, AUDITOR_A);

      ctx.advance(CLAIM_WINDOW_SECONDS - 1);
      sweepDuringNextStakeRead(ctx);
      const response = await reportFinding(ctx, contract.id, AUDITOR_A);

      expect(ctx.unlock).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual(NO_CLAIM);
      expect(ctx.store.findings.size).toBe(0);
      expect(ctx.store.pocs.size).toBe(0);
    });

    it("refuses new submissions after a lost dispute whose unlock failed and is retried by the keeper", async () => {
      const ctx = chainSetup();
      const contract = await ctx.seedContract();
      const lost = seedFlagged(ctx, contract.id);
      const other = seedFlagged(ctx, contract.id);
      await ctx.claim(contract.id, AUDITOR_A);
      expect((await submitPoc(ctx, lost.id, AUDITOR_A)).statusCode).toBe(201);
      // Verified, disputed, and the dispute goes against the auditor, all
      // inside the claim window (as the indexer writes them).
      for (const status of ["Verified", "Disputed", "Rejected"] as const) {
        await ctx.actionStore.setFindingStatus(lost.id, status, ctx.now().toISOString());
      }
      // The lost dispute releases the lock, but the unlock send fails: the
      // claim is left 'unlocking' for the keeper, and stays active because
      // a claim is only ended once its lock is free (rejectedClaimEnder).
      ctx.unlock.mockRejectedValueOnce(new Error("rpc down"));
      await expect(ctx.chainActions.applyDisputeResolved(lost.id)).rejects.toThrow("rpc down");
      await ctx.repository.releaseClaimIfUnlocked(contract.id, AUDITOR_A);
      expect((await ctx.repository.findActiveClaim(contract.id, ctx.now()))?.auditorId).toBe(AUDITOR_A);
      expect(ctx.store.contracts.get(contract.id)?.claimLock).toBe("unlocking");

      // With the unlock pending, the auditor must not get another finding in.
      const beforeRetry = await submitPoc(ctx, other.id, AUDITOR_A);
      expect(beforeRetry.statusCode).toBe(403);
      expect(beforeRetry.json()).toEqual(NO_CLAIM);
      expect((await reportFinding(ctx, contract.id, AUDITOR_A)).statusCode).toBe(403);

      // The keeper retries the unlock. No finding may be left needing the
      // stake it frees.
      expect(await ctx.chainActions.finishPendingUnlocks()).toBe(1);
      expect(ctx.unlock).toHaveBeenCalledTimes(2);
      expect(ctx.store.contracts.get(contract.id)?.claimLock).toBe("released");
      expect(pendingFindings(ctx, contract.id)).toEqual([]);

      // Nor afterwards, while the claim window is still running.
      expect((await submitPoc(ctx, other.id, AUDITOR_A)).statusCode).toBe(403);
      expect((await reportFinding(ctx, contract.id, AUDITOR_A)).statusCode).toBe(403);
      expect(ctx.store.findings.get(other.id)?.status).toBe("Flagged");
      expect(pendingFindings(ctx, contract.id)).toEqual([]);
    });
  });
});

describe("POST /api/auditor/poc when the claim lapses mid-request", () => {
  it("answers 403 when the repository's in-transaction claim check fails", async () => {
    const ctx = setup();
    const { contract } = await ctx.seedContract();
    const finding = ctx.seedFinding(contract.id);
    await ctx.claim(contract.id, "auditor_1");
    // The route's pre-check passes; the claim is gone by the time submitPoc
    // re-checks it inside its transaction.
    const pipeline = new MemoryPipelineRepository(ctx.store);
    pipeline.submitPoc = async () => "no_claim";
    const app = buildApp({
      repository: new MemoryContractRepository(ctx.store),
      pipeline,
      storage: ctx.storage,
      config: { claimWindowSeconds: CLAIM_WINDOW_SECONDS, now: () => T0 },
    });
    const body = multipartBody(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    const response = await app.inject({ method: "POST", url: "/api/auditor/poc", ...body });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "You do not hold an active claim on this contract" });
  });
});

describe("POST /api/auditor/claim when the lock and the release both fail", () => {
  const AUDITOR_A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;

  it("answers 502, logs both failures, and leaves the claim standing until it expires", async () => {
    const store = new MemoryStore();
    const repository = new MemoryContractRepository(store);
    const releaseError = new Error("db connection lost");
    repository.releaseClaim = vi.fn().mockRejectedValue(releaseError);
    const lockError = new Error("rpc unavailable");
    // The claim lock now goes through ChainActions; a throwing lockClaim is the
    // lock failure the route must answer with 502 and a claim rollback.
    const chainActions = {
      chainConfigured: true,
      lockClaim: vi.fn().mockRejectedValue(lockError),
      releaseExpiredLocks: vi.fn().mockResolvedValue(0),
      finishPendingUnlocks: vi.fn(),
      applyVerdict: vi.fn(),
      applyDisputeResolved: vi.fn(),
    } as unknown as ChainActions;
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() };
    const app = buildApp({
      repository,
      pipeline: new MemoryPipelineRepository(store),
      storage: new MemorySourceStorage(),
      config: { claimWindowSeconds: CLAIM_WINDOW_SECONDS, now: () => T0 },
      chainActions,
    });
    // The app runs with logger: false, so capture what the route writes to
    // request.log by swapping in a spy logger for each request.
    app.addHook("onRequest", async (request) => {
      request.log = logger as unknown as typeof request.log;
    });
    const record = makeContract();
    await repository.insertContract(record);
    markAnalysed(store, record.contract.id);

    const response = await app.inject({
      method: "POST",
      url: "/api/auditor/claim",
      payload: { contractId: record.contract.id, auditorId: AUDITOR_A },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "Could not lock the auditor stake on-chain; claim not applied" });
    expect(chainActions.lockClaim).toHaveBeenCalledWith(record.contract.id, AUDITOR_A);
    expect(repository.releaseClaim).toHaveBeenCalledWith(record.contract.id, AUDITOR_A);
    expect(logger.error).toHaveBeenCalledWith(
      { err: lockError, contractId: record.contract.id, auditorId: AUDITOR_A },
      "lockSubmission failed; releasing claim",
    );
    expect(logger.error).toHaveBeenCalledWith(
      { err: releaseError, contractId: record.contract.id, auditorId: AUDITOR_A },
      "releaseClaim failed",
    );
    // The release failed, so the claim is still held (it expires after the window).
    expect((await repository.findActiveClaim(record.contract.id, T0))?.auditorId).toBe(AUDITOR_A);
    });
  });

describe("POST /api/auditor/poc verdicts and stake gate", () => {
  async function claimedBy(ctx: ReturnType<typeof setup>, auditorId: string) {
    const { contract } = await ctx.seedContract();
    const finding = ctx.seedFinding(contract.id);
    await ctx.claim(contract.id, auditorId);
    return finding;
  }

  it("requests a verdict for the stored PoC and returns Passed", async () => {
    const verdicts = new FixedVerdictSource("Passed");
    const ctx = setup({ verdicts });
    const finding = await claimedBy(ctx, "auditor_1");
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(201);
    const created = PoCSubmissionSchema.parse(response.json());
    expect(created.sandboxStatus).toBe("Passed");
    expect(verdicts.requested.map((p) => p.id)).toEqual([created.id]);
    expect(ctx.store.pocs.get(created.id)?.sandboxStatus).toBe("Passed");
  });

  it("returns Failed and records it when the verdict source fails the PoC", async () => {
    const verdicts = new FixedVerdictSource("Failed");
    const ctx = setup({ verdicts });
    const finding = await claimedBy(ctx, "auditor_1");
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(201);
    const created = PoCSubmissionSchema.parse(response.json());
    expect(created.sandboxStatus).toBe("Failed");
    expect(ctx.store.pocs.get(created.id)?.sandboxStatus).toBe("Failed");
  });

  it("rejects a stake below the requirement with 403 and stores nothing", async () => {
    // Staked enough to claim; the stake then drops below the requirement
    // (e.g. slashed) before the PoC is uploaded.
    const stakeOf = vi.fn(async () => 100_000_000_000_000_000n);
    const ctx = setup({ stakeOf });
    const finding = await claimedBy(ctx, auditorWallet);
    stakeOf.mockClear().mockImplementation(async () => 99_999_999_999_999_999n);
    const put = vi.spyOn(ctx.storage, "put");
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: auditorWallet },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(stakeOf).toHaveBeenCalledWith(auditorWallet);
    expect(put).not.toHaveBeenCalled();
    expect(ctx.store.pocs.size).toBe(0);
    expect(ctx.store.findings.get(finding.id)?.status).toBe("Flagged");
  });

  it("accepts a stake equal to the requirement", async () => {
    const ctx = setup({ stakeOf: async () => 100_000_000_000_000_000n });
    const finding = await claimedBy(ctx, auditorWallet);
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: auditorWallet },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(201);
  });

  it("rejects a non-address auditorId when the stake check is on, without reading stake", async () => {
    const stakeOf = vi.fn(async () => 100_000_000_000_000_000n);
    const ctx = setup({ stakeOf });
    const finding = await claimedBy(ctx, "0x"+"a2".repeat(20));
    stakeOf.mockClear();
    const response = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(response.statusCode).toBe(400);
    expect(stakeOf).not.toHaveBeenCalled();
  });

  it("skips the stake check and logs it when no chain is configured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ctx = setup();
      const finding = await claimedBy(ctx, "auditor_1");
      const response = await ctx.submitPoc(
        { findingId: finding.id, auditorId: "auditor_1" },
        { name: "Exploit.t.sol", content: poc },
      );
      expect(response.statusCode).toBe(201);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("stake check skipped"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("POST /api/auditor/findings", () => {
  const report = {
    title: "  Unprotected sweep()  ",
    severity: "Critical",
    description: "Anyone can call sweep() and take the whole balance.",
  };
  const pocFile = { name: "Sweep.t.sol", content: poc };

  async function claimed(ctx: ReturnType<typeof setup>, auditorId = "auditor_1") {
    const { contract } = await ctx.seedContract();
    await ctx.claim(contract.id, auditorId);
    return contract;
  }

  it("creates a Submitted auditor finding with its PoC and queues the sandbox", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);

    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );

    expect(response.statusCode).toBe(201);
    const { finding, poc: created } = AuditorFindingReportSchema.parse(response.json());
    expect(finding).toMatchObject({
      contractId: contract.id,
      source: "auditor",
      title: "Unprotected sweep()",
      severity: "Critical",
      llmExplanation: report.description,
      slitherDetector: "auditor-reported",
      reportedByAuditorId: "auditor_1",
      status: "Submitted",
      claimedByAuditorId: "auditor_1",
      isFalsePositive: false,
    });
    expect(finding.statusHistory).toEqual([{ status: "Submitted", changedAt: T0.toISOString() }]);
    expect(finding.rawOutputReference).toBe(`/api/findings/${finding.id}/raw`);
    expect(created).toMatchObject({
      findingId: finding.id,
      auditorId: "auditor_1",
      sandboxStatus: "Pending",
    });
    const sha = createHash("sha256").update(poc).digest("hex");
    expect(created.testFileReference).toBe(`pocs/${created.id}/${sha}.t.sol`);
    expect(await ctx.storage.get(created.testFileReference)).toEqual(poc);
    expect(
      [...ctx.store.jobs.values()].some((j) => j.kind === "sandbox" && j.subjectId === created.id),
    ).toBe(true);

    // Listed with the contract's other findings; the report is its raw output.
    const listed = await ctx.app.inject({ url: `/api/contracts/${contract.id}/findings` });
    expect(FindingSchema.array().parse(listed.json()).map((f) => f.id)).toEqual([finding.id]);
    const raw = await ctx.app.inject({ url: finding.rawOutputReference });
    expect(raw.json()).toEqual({
      source: "auditor",
      reportedByAuditorId: "auditor_1",
      title: "Unprotected sweep()",
      severity: "Critical",
      description: report.description,
    });
  });

  it("records a decided sandbox verdict like any PoC", async () => {
    const verdicts = new FixedVerdictSource("Passed");
    const ctx = setup({ verdicts });
    const contract = await claimed(ctx);
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(201);
    const { poc: created } = AuditorFindingReportSchema.parse(response.json());
    expect(created.sandboxStatus).toBe("Passed");
    expect(verdicts.requested.map((p) => p.id)).toEqual([created.id]);
    expect(ctx.store.pocs.get(created.id)?.sandboxStatus).toBe("Passed");
  });

  it("requires contractId, auditorId, title, severity, description and file", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    const full: Record<string, string> = { contractId: contract.id, auditorId: "auditor_1", ...report };
    for (const key of Object.keys(full)) {
      const fields = { ...full };
      delete fields[key];
      const response = await ctx.reportFinding(fields, pocFile);
      expect(response.statusCode, key).toBe(400);
    }
    const noFile = await ctx.reportFinding(full);
    expect(noFile.statusCode).toBe(400);
    expect(ctx.store.findings.size).toBe(0);
  });

  it("rejects a non-multipart body with 400", async () => {
    const ctx = setup();
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/auditor/findings",
      payload: { contractId: "contract_x" },
    });
    expect(response.statusCode).toBe(400);
  });

  for (const [label, override, issue] of [
    ["a blank title", { title: "   " }, "Title is required"],
    [
      "an over-long title",
      { title: "a".repeat(AUDITOR_FINDING_TITLE_MAX_LENGTH + 1) },
      `Title must be at most ${AUDITOR_FINDING_TITLE_MAX_LENGTH} characters`,
    ],
    [
      "an over-long description",
      { description: "a".repeat(AUDITOR_FINDING_DESCRIPTION_MAX_LENGTH + 1) },
      `Description must be at most ${AUDITOR_FINDING_DESCRIPTION_MAX_LENGTH} characters`,
    ],
    ["an unknown severity", { severity: "Severe" }, undefined],
  ] as const) {
    it(`rejects ${label} with 400 and stores nothing`, async () => {
      const ctx = setup();
      const contract = await claimed(ctx);
      const put = vi.spyOn(ctx.storage, "put");
      const response = await ctx.reportFinding(
        { contractId: contract.id, auditorId: "auditor_1", ...report, ...override },
        pocFile,
      );
      expect(response.statusCode).toBe(400);
      const body = response.json() as { error: string; issues: string[] };
      expect(body.error).toBe("Invalid finding report");
      if (issue) expect(body.issues).toContain(issue);
      expect(put).not.toHaveBeenCalled();
      expect(ctx.store.findings.size).toBe(0);
    });
  }

  it("rejects a non-.t.sol filename with 400", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      { name: "Sweep.sol", content: poc },
    );
    expect(response.statusCode).toBe(400);
    expect((response.json() as { issues: string[] }).issues).toContain(
      "Filename must end in .t.sol",
    );
  });

  it("rejects a PoC file over the limit with 413", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      { name: "Sweep.t.sol", content: Buffer.alloc(POC_SOURCE_MAX_BYTES + 1, 0x61) },
    );
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: "PoC file exceeds the 100 KB limit" });
  });

  it("returns 404 for an unknown contract", async () => {
    const ctx = setup();
    const response = await ctx.reportFinding(
      { contractId: "contract_missing", auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(404);
  });

  it("returns 403 when the auditor holds no claim", async () => {
    const ctx = setup();
    const { contract } = await ctx.seedContract();
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "You do not hold an active claim on this contract" });
  });

  it("returns 403 when another auditor holds the claim", async () => {
    const ctx = setup();
    const contract = await claimed(ctx, "auditor_2");
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(403);
    expect(ctx.store.findings.size).toBe(0);
  });

  it("returns 403 once the claim has expired", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    ctx.advance(CLAIM_WINDOW_SECONDS);
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(403);
  });

  it("answers 403 when the repository's in-transaction claim check fails", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    const pipeline = new MemoryPipelineRepository(ctx.store);
    pipeline.submitAuditorFinding = async () => "no_claim";
    const app = buildApp({
      repository: new MemoryContractRepository(ctx.store),
      pipeline,
      storage: ctx.storage,
      config: { claimWindowSeconds: CLAIM_WINDOW_SECONDS, now: () => T0 },
    });
    const body = multipartBody(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    const response = await app.inject({ method: "POST", url: "/api/auditor/findings", ...body });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "You do not hold an active claim on this contract" });
    expect(ctx.store.findings.size).toBe(0);
  });

  it("rejects a stake below the requirement with 403 and stores nothing", async () => {
    // Staked enough to claim; the stake then drops below the requirement.
    const stakeOf = vi.fn(async () => 100_000_000_000_000_000n);
    const ctx = setup({ stakeOf });
    const contract = await claimed(ctx, auditorWallet);
    stakeOf.mockClear().mockImplementation(async () => 99_999_999_999_999_999n);
    const put = vi.spyOn(ctx.storage, "put");
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: auditorWallet, ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "Auditor stake is below the required stake" });
    expect(stakeOf).toHaveBeenCalledWith(auditorWallet);
    expect(put).not.toHaveBeenCalled();
    expect(ctx.store.findings.size).toBe(0);
    expect(ctx.store.pocs.size).toBe(0);
  });

  it("accepts a stake equal to the requirement", async () => {
    const ctx = setup({ stakeOf: async () => 100_000_000_000_000_000n });
    const contract = await claimed(ctx, auditorWallet);
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: auditorWallet, ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(201);
  });

  it("rejects a non-address auditorId when the stake check is on, without reading stake", async () => {
    const stakeOf = vi.fn(async () => 100_000_000_000_000_000n);
    const ctx = setup({ stakeOf });
    const contract = await claimed(ctx, auditorWallet);
    stakeOf.mockClear();
    const response = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    expect(response.statusCode).toBe(400);
    expect(stakeOf).not.toHaveBeenCalled();
  });

  it("is not Flagged, so POST /api/auditor/poc cannot submit a second PoC against it", async () => {
    const ctx = setup();
    const contract = await claimed(ctx);
    const created = await ctx.reportFinding(
      { contractId: contract.id, auditorId: "auditor_1", ...report },
      pocFile,
    );
    const { finding } = AuditorFindingReportSchema.parse(created.json());
    const second = await ctx.submitPoc(
      { findingId: finding.id, auditorId: "auditor_1" },
      { name: "Exploit.t.sol", content: poc },
    );
    expect(second.statusCode).toBe(409);
  });
});

# Developer guide

For anyone working on the code: how the system is put together, how to run it locally, where
things live, and how to change it safely. This is an overview. The per-package docs and runbooks
go into more detail, and this guide links to them instead of repeating them. For using the app,
see the [user guide](user-guide.md).

Contents:

1. [Architecture overview](#1-architecture-overview)
2. [Setting up a development environment](#2-setting-up-a-development-environment)
3. [Codebase structure and module overview](#3-codebase-structure-and-module-overview)
4. [How to contribute and extend the system](#4-how-to-contribute-and-extend-the-system)

## 1. Architecture overview

A developer uploads a Solidity contract and funds a bounty, which is held in on-chain escrow. The
analysis worker runs Slither on it and asks an LLM to explain each finding. The LLM is advisory
only and never changes a status or payout. An auditor stakes, claims the contract for a limited
time, and uploads a Foundry proof of concept (PoC). The sandbox re-runs the PoC, and a finding
only becomes Verified if the PoC reproduces. If the developer does not dispute it during the
challenge window, escrow pays the auditor. If they do, the arbiter rules, and an auditor who loses
has half their stake slashed.

![Component and deployment diagram](../uml/component-deployment-diagram.png)

_Figure 1. Component and deployment diagram (source:
[`uml/component-deployment-diagram.mmd`](../uml/component-deployment-diagram.mmd))._

How a request moves through the system: the browser (with MetaMask and Sign-In with Ethereum)
talks to the Next.js web app, which proxies everything under `/api/*` to the Fastify API. The API
is the only component that talks to Postgres. It also uses viem to read from the chain, send
operator transactions and index contract events. Users sign their own transactions (fund, stake,
dispute) in the browser. The analysis worker polls a jobs table in Postgres, runs Slither and the
LLM, and hands PoCs to an offline Foundry sandbox.

| Component | Source             | What it does                                                                                                                           |
| --------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| web       | `apps/web`         | Next.js UI for developers, auditors and arbiters. Forwards `/api/*` to the API, or serves MSW mocks in demo mode.                      |
| api       | `apps/api`         | Fastify. Owns the database, enforces every status transition, queues jobs, signs operator transactions and indexes contract events.    |
| analysis  | `workers/analysis` | Python. Polls the jobs table. Analysis jobs run Slither and the LLM explainer; sandbox jobs run a PoC and report Verified or Rejected. |
| sandbox   | `workers/sandbox`  | Offline Foundry image the PoC runs in. Under Compose it is a throwaway container; on AKS it is a Kata-isolated Job.                    |
| contracts | `contracts`        | Foundry: `BountyEscrow` (bounty and payout), `AuditorStaking` (stake, locks, slashing), `DisputeResolution` (disputes and rulings).    |
| shared    | `packages/shared`  | Zod schemas: the data contract between web, api, the tests and, through generated JSON Schema, the Python worker.                      |

Design rules the code follows:

- **Status is decided in one place.** Every finding and contract status change goes through
  `transitionFinding` / `transitionContract` and the tables in
  `apps/api/src/status/transitions.ts`, whether it comes from an API route or from the chain event
  indexer. The finding lifecycle is `Flagged → Submitted → Verified → Disputed/Rejected → Paid`.
- **The chain holds the money, the API holds the workflow.** Users sign their own transactions in
  the browser. The API only signs as the operator (recording a submission or verification, locking
  stakes) and reads events back to update the database.
- **The LLM is advisory.** Its text is shown next to a finding, but nothing in the status or
  payout logic reads it.
- **Storage is pluggable.** Every API store is an interface with an in-memory and a Postgres
  implementation, so unit tests need no database.

Diagrams and design records in the repo:

| What                                                                | Where                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Class diagram                                                       | [`uml/class-diagram.png`](../uml/class-diagram.png)                                                                                                                                                                                 |
| Component and deployment diagram                                    | [`uml/component-deployment-diagram.png`](../uml/component-deployment-diagram.png)                                                                                                                                                   |
| Sequence: submit and analysis                                       | [`uml/sequence-01-submit-and-analysis.png`](../uml/sequence-01-submit-and-analysis.png)                                                                                                                                             |
| Sequence: claim, stake, PoC, verify                                 | [`uml/sequence-02-claim-stake-poc-verify.png`](../uml/sequence-02-claim-stake-poc-verify.png)                                                                                                                                       |
| Sequence: dispute or automatic payout                               | [`uml/sequence-03-dispute-or-autopay.png`](../uml/sequence-03-dispute-or-autopay.png)                                                                                                                                               |
| Azure layers, identity flow, request path                           | [devops/architecture.md](devops/architecture.md)                                                                                                                                                                                    |
| Architecture decisions                                              | ADRs [0001](adr/0001-azure-environment-topology.md), [0002](adr/0002-aks-everywhere-and-azure-dns.md), [0003](adr/0003-shared-subscription-isolation.md), [0004](adr/0004-poc-sandbox-on-aks.md)                                    |
| Design specs: analysis pipeline, on-chain lifecycle, sandbox on AKS | [analysis pipeline](superpowers/specs/2026-10-19-analysis-pipeline-design.md), [on-chain lifecycle](superpowers/specs/2026-10-20-onchain-lifecycle-design.md), [sandbox on AKS](superpowers/specs/2026-11-05-sandbox-aks-design.md) |

Each diagram has its Mermaid source (`.mmd`) next to the PNG in [`uml/`](../uml/).

## 2. Setting up a development environment

### Prerequisites

| Tool                            | Needed for                             |
| ------------------------------- | -------------------------------------- |
| Node 22 (`.nvmrc`) and pnpm 9   | Anything TypeScript                    |
| Git (with submodules)           | `contracts/lib/forge-std`              |
| Docker with Compose 2.24+       | The local stack, Postgres, the sandbox |
| Foundry v1.3.5                  | `contracts/`                           |
| uv (installs Python 3.12)       | `workers/analysis`                     |
| Terraform 1.9.8, TFLint, Helm 3 | Only for `infra/` and `deploy/`        |

You only need the toolchains for the parts you change. For frontend work, Node and pnpm are
enough.

### Clone and install

```sh
git clone --recurse-submodules https://github.com/cse416-fa26-sixseven/bug-bounty-marketplace.git
cd bug-bounty-marketplace
nvm use
corepack enable              # or: npm install -g pnpm@9
pnpm install

pnpm lint && pnpm typecheck && pnpm test && pnpm build      # should all pass
```

### Ways to run it

From lightest to heaviest. Pick the one that matches what you are working on.

**1. Web app with mocks.** No API, database or chain. Use this for UI work.

```sh
NEXT_PUBLIC_API_MOCKING=enabled pnpm dev      # http://localhost:3000
```

If the page shows "Could not start the demo", see
[Common problems](#common-problems).

**2. API on its own.** Without `DATABASE_URL` it keeps everything in memory. With it, migrations
run at startup (`MIGRATE_ON_BOOT`, on by default).

```sh
docker compose up -d db
DATABASE_URL=postgres://bbm:bbm@localhost:5432/bbm pnpm --filter @bbm/api dev
```

**3. Analysis worker on its own.**

```sh
cd workers/analysis && uv sync
uv run uvicorn analysis.app:app --reload --port 8000
```

For LLM explanations, put `LLM_ENDPOINT`, `LLM_MODEL` and `LLM_API_KEY` in
`workers/analysis/.env` (git-ignored; copy `.env.example`). Without them the explanations fall
back to Slither's own text. Run one poller per database: leave `DATABASE_URL` out of `.env` while
the Compose stack is running (see [workers/analysis/README.md](../workers/analysis/README.md)).

**4. Full stack in Docker Compose** (db, api, web, analysis, anvil):

```sh
pnpm stack:up
pnpm stack:deploy-contracts
pnpm stack:down              # stops and removes volumes
```

Ports: web 3000, api 3001, analysis 8000, anvil 8545, Postgres 5432 (user and password `bbm`).

**5. Full on-chain lifecycle.** A fresh database and chain, the contracts deployed with a
60-second challenge window, and the PoC sandbox on. `stack:demo` builds the sandbox image
(`bbm-sandbox:latest`) if it is missing.

```sh
pnpm stack:demo
NEXT_PUBLIC_API_MOCKING=disabled API_INTERNAL_URL=http://localhost:3001 \
  pnpm --filter @bbm/web dev
pnpm demo:lifecycle          # optional: the whole lifecycle from the CLI, prints LIFECYCLE OK
```

Against the local Anvil chain the web app signs with Anvil's built-in developer, auditor and
arbiter accounts, one per role; no wallet extension is involved. MetaMask is used only on a chain
other than Anvil. For the testnet, see the [Sepolia runbook](contracts/sepolia.md). You do not
need any Azure environment (test, staging, prod) for development; to bring one up, follow
[Azure bootstrap](devops/azure-bootstrap.md).

### Running the tests

| What                                | Command                                                               |
| ----------------------------------- | --------------------------------------------------------------------- |
| All TypeScript unit tests           | `pnpm -r test` (no network, no stack)                                 |
| API against Postgres                | `DATABASE_URL=... pnpm --filter @bbm/api test`                        |
| Contracts                           | `cd contracts && forge test` (run `forge snapshot` after gas changes) |
| Analysis worker                     | `cd workers/analysis && uv run pytest -q`                             |
| System tiers (need a running stack) | `pnpm test:integration`, `test:regression`, `test:smoke`, `test:e2e`  |
| On-chain browser tests              | `scripts/ci-e2e-chain.sh` (fresh `stack:demo`)                        |

[tests/README.md](../tests/README.md) explains each system tier, the environment variables it
needs, and how to update the regression goldens. Reports and coverage are described in
[testing/README.md](testing/README.md).

### Common problems

- **"Could not start the demo" under `pnpm dev` with mocks on:** the mock service worker did not
  start. Check that you opened `http://localhost:3000` (service workers need `localhost` or
  HTTPS). If it persists, serve a production build of the mocked app:
  `NEXT_PUBLIC_API_MOCKING=enabled pnpm --filter @bbm/web build`, then
  `pnpm --filter @bbm/web exec next start`.
- **"error getting credentials" when building images on WSL:** run with an empty Docker config
  (`DOCKER_CONFIG=/tmp/dc`, with a `config.json` that contains `{}`).
- **Sandbox jobs never finish:** outside `stack:demo`, the sandbox needs the opt-in
  `docker-compose.sandbox.yml` overlay, `DOCKER_GID` set to the Docker socket's group, and the
  `bbm-sandbox:latest` image built (README, "Live analysis pipeline").
- **Analysis jobs never run:** the worker only reads jobs from Postgres. If the API runs without
  `DATABASE_URL`, jobs stay in memory and are never processed.
- **A transaction went through but the step failed in the UI:** repeat the step. A step that
  already happened on-chain goes straight to the API call.
- **Tests fail on Node 20:** use Node 22 (`nvm use`); `package.json` requires `>=22`.

## 3. Codebase structure and module overview

The repo is a pnpm monorepo. `apps/*`, `packages/*` and `tests` are pnpm packages. `workers/` and
`contracts/` have their own toolchains.

| Folder               | What is in it                                                  | Docs                                                           |
| -------------------- | -------------------------------------------------------------- | -------------------------------------------------------------- |
| `apps/web/`          | Next.js frontend                                               | [web.md](web.md)                                               |
| `apps/api/`          | Fastify API                                                    | [api.md](api.md)                                               |
| `packages/shared/`   | Zod schemas, generated JSON Schema, ABIs                       | [shared.md](shared.md)                                         |
| `workers/analysis/`  | Python worker: Slither, LLM, job loop                          | [workers/analysis/README.md](../workers/analysis/README.md)    |
| `workers/sandbox/`   | Offline Foundry image for PoCs                                 | [workers/sandbox/README.md](../workers/sandbox/README.md)      |
| `contracts/`         | Foundry: escrow, staking, disputes                             | [contracts/overview.md](contracts/overview.md)                 |
| `tests/`             | `@bbm/system-tests`: integration, regression, smoke, e2e, load | [tests/README.md](../tests/README.md)                          |
| `infra/`             | Azure Terraform, `up.sh` / `down.sh`                           | [infra/terraform/README.md](../infra/terraform/README.md)      |
| `deploy/helm/`       | Helm charts `bbm` and `bbm-platform`                           | [deploy/helm/README.md](../deploy/helm/README.md)              |
| `scripts/`           | Stack, demo and CI helper scripts                              |                                                                |
| `uml/`               | Mermaid diagrams and rendered PNGs                             |                                                                |
| `docs/`              | The guides, package docs, ADRs, runbooks, specs                | [README.md](README.md)                                         |
| `.github/workflows/` | `ci.yml` and the Azure workflows                               | root [README](../README.md#cicd), [devops/cd.md](devops/cd.md) |

### apps/api (Fastify, TypeScript)

`src/app.ts` builds the app from `AppOptions`. Every dependency can be injected and defaults to an
in-memory version. `src/index.ts` reads the environment, connects to Postgres and the chain, and
passes the real implementations in.

| Module       | Responsibility                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `contracts/` | Contract upload, listing, the auditor queue and claims; source storage (memory, disk, Azure Blob); lifecycle routes       |
| `pipeline/`  | Findings, PoCs, jobs, analysis status, developer notes; reads sandbox verdicts                                            |
| `status/`    | The finding and contract transition tables and the guarded status writer                                                  |
| `disputes/`  | Disputes, rulings and false-positive marks                                                                                |
| `chain/`     | viem clients, typed ports for the three contracts, operator transactions, the verdict loop, payout keeper, dispute lapser |
| `indexer/`   | Reads contract events and applies them to the database (claim locks, dispute settlement, finding status)                  |
| `auth/`      | Sign-In with Ethereum (EIP-4361), HMAC session cookies, and session revocation on logout                                  |
| `http/`      | Multipart helpers and rate limiting                                                                                       |
| `db/`        | Migration runner and numbered SQL migrations (`0001` to `0012` today)                                                     |
| `testing/`   | Test helpers, including `repository-suite.ts`, which runs one suite against both the memory and the Postgres repositories |

Most areas have the same layout: `repository.ts` (the interface), `memory-repository.ts`,
`pg-repository.ts`, `routes.ts`, and tests next to each file.

### apps/web (Next.js, TypeScript)

| Path                                | Responsibility                                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/`                          | Routes: `submit`, `contracts` (developer), `auditor`, `arbiter`, `guide`, `healthz`                                                    |
| `src/components/`                   | Shared UI (header, role switcher, status badge, wallet badge, tx link)                                                                 |
| `src/lib/api/`                      | Typed API clients per role; responses are parsed with the `@bbm/shared` schemas                                                        |
| `src/lib/chain/`, `src/lib/wallet/` | Chain config from `GET /api/chain`, contract calls, the three wallet modes (mock, local Anvil keys, injected) and transaction tracking |
| `src/mocks/handlers/`               | MSW handlers split by area (`developer`, `auditor`, `arbiter`, `chain`), composed in `index.ts`; `live.ts` lets real routes through    |
| `src/mocks/db/`                     | In-memory mock database, split the same way; `timing.ts` holds the shortened demo timers                                               |
| `src/proxy.ts`                      | Forwards `/api/*` to `API_INTERNAL_URL`                                                                                                |

### packages/shared

The single source of truth for data shapes: `common.ts`, `contract.ts`, `bounty.ts`, `finding.ts`,
`poc-submission.ts`, `dispute.ts`, `auditor-profile.ts`, `analysis.ts`, `chain.ts` and `wei.ts`,
plus the contract ABIs in `src/abi/`. The files in `schema/*.json` are generated from the Zod
schemas so the Python worker can use them.

### workers/analysis (Python, uv)

Modules are under `src/analysis/`.

| Module                                                           | Responsibility                                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `worker.py`, `jobs.py`                                           | Job loop that claims jobs from the Postgres jobs table                           |
| `analysis_job.py`, `slither_runner.py`, `solc.py`, `findings.py` | Runs Slither with the right solc version and turns detector output into findings |
| `llm.py`                                                         | LLM explanations (advisory; falls back to Slither's text)                        |
| `sandbox_job.py`, `sandbox.py`, `sandbox_k8s.py`                 | Runs a PoC in the sandbox (Docker locally, a Kata Job on AKS)                    |
| `app.py`                                                         | FastAPI with `/health` and `/analyze`                                            |
| `generated/models.py`                                            | Pydantic models generated from the shared JSON Schema (do not edit by hand)      |

### contracts (Solidity, Foundry)

The three contracts are `src/BountyEscrow.sol`, `src/AuditorStaking.sol` and
`src/DisputeResolution.sol`. `script/Deploy.s.sol` deploys and wires them, and the wiring order
matters ([contracts/overview.md](contracts/overview.md#wiring-order) explains why). Tests are in
`test/`, and gas numbers are tracked in the committed `.gas-snapshot`.

### tests (@bbm/system-tests)

Integration, regression (API goldens), smoke, Playwright E2E and k6 load tests, all against a
running stack. The package has no `test` script on purpose, so `pnpm -r test` never needs a
stack.

## 4. How to contribute and extend the system

### Workflow

1. Pull the current milestone's integration branch (now `feat/m6-final`; see the Git workflow
   section of [CLAUDE.md](../CLAUDE.md)) and cut a sub-branch from it, named by type: `feat/…`,
   `fix/…`, `test/…`, `docs/…` or `ci/…`.
2. Keep commits small and use Conventional Commits prefixes (`feat:`, `fix:`, `docs:`, `test:`,
   `refactor:`, `chore:`, `ci:`).
3. Before each commit, run lint, typecheck, test and build for what you touched. For infra that is
   `ci-static.sh`, `helm lint` and actionlint. Commit only when it passes.
4. Open a PR into the integration branch with `gh pr create`. `ci.yml` path-filters its jobs, and
   the required check is `CI OK`.
5. Have the diff reviewed by a fresh reviewer who has not been working on it (CLAUDE.md requires a
   fresh reviewer sub-agent on every PR). The review covers correctness and tests, schema
   consistency across packages, real network calls in unit tests, and scope creep. Fix what it
   finds.
6. Merge with `gh pr merge --merge --delete-branch`: a merge commit, not a squash.

The final PR from the integration branch into `main` at the end of a milestone is left for the
whole team to review.

### Rules that keep the codebase consistent

- TypeScript is strict everywhere, and every package extends `tsconfig.base.json`.
- Unit tests never touch the network. Use the in-memory repositories, MSW, or injected fakes. The
  Python tests run with sockets disabled.
- Do not hand-edit generated files (`packages/shared/schema/*.json`,
  `workers/analysis/src/analysis/generated/models.py`, the ABIs in `packages/shared/src/abi/`).
  CI fails if the schema or the models drift.
- Status changes only go through `apps/api/src/status/transitions.ts`.
- Never commit secrets or subscription ids, and never hardcode a domain in infra or workflows.
  Local secrets go in git-ignored `.env` files,
  and cloud secrets go in Key Vault.
- Keep `ci.yml` free of anything Azure. Anything that needs cloud credentials gets its own
  workflow.

### Common changes

**Changing or adding a data type.** Edit or add the Zod schema in `packages/shared/src/` and
export it from `index.ts`. Run `pnpm --filter @bbm/shared gen:schema`, and in `workers/analysis`
run `uv run scripts/gen-types.sh`. Commit both outputs. Then update the API repositories (plus a
new migration if the database changes), the web clients and mocks, and the regression goldens if
any response changed (`pnpm --filter @bbm/system-tests test:regression -u`).

**Adding an API endpoint.**

1. Put the route in the right area's `routes.ts`. A new area gets its own `register…Routes`
   function, called from `registerRoutes` in `src/app.ts`.
2. Validate the input and shape the output with the `@bbm/shared` schemas.
3. If it needs storage, add the method to that area's repository interface and implement it in
   both `memory-repository.ts` and `pg-repository.ts`. Cover both through `describeRepositories`
   in `src/testing/repository-suite.ts`.
4. Test it with `app.inject` (see an existing `routes.test.ts`), add an integration test in
   `tests/integration/`, and document the route in [api.md](api.md).
5. Add a matching MSW handler in `apps/web/src/mocks/handlers/` so the mocked UI still works.

**Changing the database.** Add the next numbered file in `apps/api/src/db/migrations/` (the latest
is `0012_revoked_sessions.sql`, so the next is `0013_<name>.sql`). Never edit a migration that has
been merged. Migrations run when the API starts, or as a separate step with
`pnpm --filter @bbm/api build && pnpm --filter @bbm/api migrate` (the script runs the built
`dist/migrate-cli.js`). If the change moves existing data, add a migration test
(`src/db/migration-0011.test.ts` is an example).

**Adding a finding or contract status, or a transition.** Change `FindingStatusSchema` /
`ContractStatusSchema` in `@bbm/shared` and the tables in `apps/api/src/status/transitions.ts`
together. Update the indexer if an on-chain event drives the change, the status badge in the web
app, and the docs (the README lifecycle and `uml/`).

**Adding a page or UI flow.** Add the route under `apps/web/src/app/`, the API client function in
`src/lib/api/<role>.ts`, and the handlers and fixture data in that role's `mocks/handlers/` and
`mocks/db/` files. Shared UI goes in `src/components/`. Test with vitest and, for a complete flow,
add a Playwright spec in `tests/e2e/`.

**Changing a smart contract.** Edit `contracts/src/`, add forge tests, run `forge snapshot` and
commit `.gas-snapshot`. If the ABI changes, regenerate `packages/shared/src/abi/` with
`pnpm --filter @bbm/shared gen:abi` and update the API's `chain/` port and the web app's
`lib/chain/calls.ts`. If the wiring changes, update `script/Deploy.s.sol`.

**Changing Slither post-processing or the LLM explainer.** Work in
`workers/analysis/src/analysis/` (`findings.py`, `llm.py`). Add pytest cases with recorded
fixtures (no live LLM calls in tests) and run:

```sh
uv run ruff check . && uv run ruff format --check . && uv run pytest -q
```

**Adding a worker service.** Follow [workers.md](workers.md): its own directory and toolchain (uv
for Python, Cargo for Rust), a Dockerfile, a path-filtered CI job, and types generated from
`packages/shared/schema`. Then add it to `docker-compose.yml` and the `deploy/helm/bbm` chart.

**Changing infrastructure.** Read the ADRs first; the interfaces between the Terraform stacks,
Helm and the workflows are pinned there. Run stacks through
`infra/terraform/scripts/tf.sh <stack> <env> <cmd>`, and see
[infra/terraform/README.md](../infra/terraform/README.md) and
[deploy/helm/README.md](../deploy/helm/README.md).

### Where to document a change

| If you changed                  | Update                                                        |
| ------------------------------- | ------------------------------------------------------------- |
| An API route or env var         | [api.md](api.md)                                              |
| A web page, mock or wallet mode | [web.md](web.md)                                              |
| A shared schema                 | [shared.md](shared.md)                                        |
| A contract                      | [contracts/overview.md](contracts/overview.md)                |
| A test tier or command          | [tests/README.md](../tests/README.md)                         |
| A user-visible flow             | [user-guide.md](user-guide.md)                                |
| An architectural decision       | A new ADR in [adr/](adr/)                                     |
| Commands or conventions         | [CLAUDE.md](../CLAUDE.md) and the root [README](../README.md) |

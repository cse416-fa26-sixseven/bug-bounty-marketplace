# User guide

How to run BountyGuard and use it as a developer, an auditor or an arbiter. For working on the
code, see the [developer guide](developer-guide.md).

Contents:

1. [Introduction](#1-introduction)
2. [Installation and getting started](#2-installation-and-getting-started)
3. [Usage walkthrough](#3-usage-walkthrough)
4. [FAQ and troubleshooting](#4-faq-and-troubleshooting)

All screenshots except Figure 2 were taken in demo mode (mock API, simulated wallets, 1440 px
wide browser). Figure 2 shows the hosted site, signed out. On a real chain the pages are the same,
with ETH amounts and wallet prompts where demo mode shows simulated values.

## 1. Introduction

BountyGuard is a bug-bounty marketplace for Solidity smart contracts. Developers post a contract
with a bounty attached, and security researchers (auditors) are paid if they can prove the
contract is vulnerable. Slither and an LLM point auditors in the right direction, but nobody is
paid for what the AI says. Money only moves when a proof-of-concept exploit runs and passes in
the sandbox.

A bounty normally goes like this:

1. A developer uploads a `.sol` file and funds a bounty. The funds sit in on-chain escrow.
2. Slither runs static analysis on the contract, and the LLM writes a plain-English explanation
   for each finding. The explanations are advisory. They never change a finding's status or the
   payout.
3. An auditor posts a stake, claims the contract (exclusively, for a limited time) and submits a
   Foundry proof-of-concept (PoC) test.
4. The sandbox re-runs the PoC. If it passes, the finding is marked Verified.
5. The developer then has a challenge window to dispute it. If they don't, escrow pays the
   auditor. The first verified PoC wins and the bounty closes.
6. If the developer disputes, the arbiter decides. An auditor who loses the dispute has half
   their stake slashed.

Auditors can also mark a finding as a false positive, or report a bug that Slither missed,
together with the PoC that proves it.

### Roles

| Role      | Who                                                      | What they do in the app                                                    |
| --------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| Developer | Teams shipping smart contracts                           | Upload contracts, fund bounties, read findings, dispute, reclaim or cancel |
| Auditor   | Independent security researchers                         | Stake, claim contracts, submit PoCs, report new findings, withdraw payouts |
| Arbiter   | A trusted platform admin (the address set at deployment) | Review disputes and rule for or against the auditor                        |

### Finding statuses

A finding goes `Flagged → Submitted → Verified → Paid` when nothing goes wrong. A failed PoC sends
it to Rejected instead. A dispute sends a Verified finding to Disputed, where the arbiter either
pays it out or rejects it. A finding an auditor reports themselves skips Flagged and starts at
Submitted.

| Status    | What it means                                                |
| --------- | ------------------------------------------------------------ |
| Flagged   | Slither reported it, but nobody has proven it yet            |
| Submitted | An auditor uploaded a PoC and the sandbox is running it      |
| Verified  | The PoC passed, and the challenge window is open             |
| Disputed  | The developer challenged it and it is waiting on the arbiter |
| Rejected  | The PoC failed, or the arbiter ruled against the auditor     |
| Paid      | Escrow paid the auditor                                      |

## 2. Installation and getting started

There are three ways to use BountyGuard:

| Mode                | What is real                                                               | Good for                                    |
| ------------------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| A. Demo (mocked)    | Only the UI. Analysis, the sandbox, wallets and payments are simulated.    | A quick look around. Needs only Node.       |
| B. Local full stack | Everything: API, Postgres, Slither + LLM, sandbox, and a local Anvil chain | End-to-end demos and testing                |
| C. Hosted (Sepolia) | Everything, on the Sepolia testnet, with your own MetaMask wallet          | Using the deployed site, nothing to install |

### Prerequisites

- Mode C: a desktop browser with MetaMask and Sepolia test ETH from a faucet. Nothing else.
- Modes A and B: Node 22 (see `.nvmrc`) and pnpm 9 (`corepack enable`).
- Mode B also needs Docker with Compose 2.24 or newer. `pnpm demo:lifecycle` needs `curl` and
  `jq`.

For modes A and B, clone the repo with its submodules and install:

```sh
git clone --recurse-submodules https://github.com/cse416-fa26-sixseven/bug-bounty-marketplace.git
cd bug-bounty-marketplace
nvm use
corepack enable
pnpm install
```

### A. Demo mode (no backend)

```sh
NEXT_PUBLIC_API_MOCKING=enabled pnpm dev
```

Open <http://localhost:3000>. A "Demo environment" banner says the data is simulated. Each role
has a fixed mock identity, so there is no wallet to connect. Reloading the page resets all demo
data and timers; moving between pages with the sidebar and the role selector keeps them.

If the page shows "Could not start the demo" instead, serve a production build of the same demo
(this is how the screenshots in this guide were taken):

```sh
NEXT_PUBLIC_API_MOCKING=enabled pnpm --filter @bbm/web build
pnpm --filter @bbm/web exec next start        # http://localhost:3000
```

![Overview page in demo mode](images/guide/overview-demo-mode.png)

_Figure 1. Overview page in demo mode, with the "Demo environment" banner, the role selector
(Developer, Auditor, Arbiter) and the mock wallet badge in the header._

### B. Local full stack

```sh
pnpm stack:demo
NEXT_PUBLIC_API_MOCKING=disabled API_INTERNAL_URL=http://localhost:3001 \
  pnpm --filter @bbm/web dev
```

`pnpm stack:demo` starts Postgres and a local Anvil chain, deploys the contracts with a 60-second
challenge window, and starts the API, the analysis service and the PoC sandbox. Open
<http://localhost:3000> once it is up. The banner reads "Local test chain".

- Each role (developer, auditor, arbiter) has its own Anvil test account. When you switch roles,
  the app signs you in to the API with Sign-In with Ethereum, without a wallet popup.
- No real funds are involved, and data stays until the stack is restarted.
- For LLM explanations, set `LLM_ENDPOINT`, `LLM_MODEL` and `LLM_API_KEY` in
  `workers/analysis/.env`. Without them the explanations fall back to Slither's own text.

To check the stack without a browser, run `pnpm demo:lifecycle`. It runs the payout and dispute
paths from the command line and prints `LIFECYCLE OK`. `pnpm stack:down` stops everything.

### C. Hosted site on Sepolia

The production site is <https://prod.bug-bounty.cse416-group.pranavjothivel.com>. It is the only
hosted environment connected to the chain: staging
(<https://staging.bug-bounty.cse416-group.pranavjothivel.com>) runs the same build without the
chain, so it has no wallet sign-in or on-chain steps. Everything below is about production.
The contracts are on the Sepolia testnet (chain id `11155111`); their addresses are in the
[Sepolia runbook](contracts/sepolia.md#current-deployment). Nothing uses real funds.

1. Open the site. The Overview page loads without signing in, and the banner reads "Sepolia
   testnet".
2. Install MetaMask and get Sepolia ETH from a faucet. A developer needs the bounty they post
   plus gas. An auditor needs the 0.1 ETH stake plus gas.
3. Click **Connect wallet** in the header. MetaMask asks you to connect, switch to Sepolia if you
   are on another network, and sign a Sign-In with Ethereum message. There is no password or
   registration.
4. Your connected account is your identity in every role. The role selector only changes which
   workspace you see. To act as a second person, switch accounts in MetaMask and connect again.
5. Only the arbiter account set at deployment can rule on disputes. Any other account sees "Only
   the arbiter can view and rule on disputes."

On this deployment the challenge window is 600 seconds (10 minutes) and the required stake is
0.1 ETH. `GET /health` returns `{"status":"ok"}` when the site is up, and `GET /api/chain`
returns the chain id, the contract addresses, the challenge window and the required stake.

![Overview page of the hosted site, signed out](images/guide/hosted-overview-signed-out.png)

_Figure 2. The hosted production site before signing in: the "Sepolia testnet" banner, the role
selector and the Connect wallet button._

### The Getting started page

Every mode has a Getting started page at `/guide` (also in the sidebar). It lists each role's
steps with the numbers for the environment you are on (stake amount, challenge window) and has
two downloads: a sample contract and a sample PoC. They are the quickest way to try the whole
flow. In demo mode the samples only demonstrate the upload; on a real chain they are a
vulnerable vault and a Foundry test that exploits it.

![Getting started page in demo mode](images/guide/getting-started-page.png)

_Figure 3. Getting started page in demo mode: one card per role, and the sample contract and
sample PoC downloads._

## 3. Usage walkthrough

This section follows one bounty from upload to payout, then covers a dispute. Use the role
selector in the header, or the sidebar, to move between developer, auditor and arbiter.

### 3.1 Developer: submit a contract and fund a bounty

1. Choose **Developer**, then **New bounty** in the sidebar (`/submit`).
2. Under **01 / Contract source**, choose one `.sol` file of at most 100 KB. The sample contract
   works.
3. Under **02 / Bounty terms**, enter a bounty amount above zero, pick a currency and set a
   deadline in the future.
4. Click **Submit contract**. The app opens the contract's page.

![Submit a contract form in demo mode](images/guide/submit-contract-form.png)

_Figure 4. Submit a contract form in demo mode, with the sample contract chosen and the bounty
terms filled in._

5. Wait for the analysis. The Findings section says "Analysis is still running" and refreshes on
   its own. Findings appear after about 3 seconds in demo mode and in under a minute on a real
   stack. If the contract does not compile, the page shows "Analysis failed" with the compiler's
   message, and the contract can't be funded or claimed.
6. On a real chain, click **Fund bounty** once the analysis is done and confirm the transaction.
   This locks the bounty in escrow and lists the contract for auditors. Funding only opens after
   a successful analysis. In demo mode there is no funding step: the bounty is simulated from
   the moment you submit.

![Contract page with findings in demo mode](images/guide/contract-findings-developer.png)

_Figure 5. A developer's contract page in demo mode after the simulated analysis: contract status,
the Reclaim and Cancel buttons, and two Flagged findings._

Each finding card shows the severity, the detector name, where it came from (Slither + AI, or an
auditor's report), the AI explanation, the current status and a collapsible **Finding status
history**. **Show raw Slither output** reveals the detector output. **Add a note** leaves a
developer note on the finding, for example "known issue, fixed in v2"; the claiming auditor and
the arbiter see it read-only.

Everything you submitted is listed under **My contracts** (`/contracts`), with a search box and a
status filter.

Other buttons on the contract page:

| Button                 | When it is available                                                  | What it does                                |
| ---------------------- | --------------------------------------------------------------------- | ------------------------------------------- |
| Cancel contract        | While the contract is Open                                            | Closes the contract and its bounty          |
| Reclaim bounty         | After the deadline, if no finding is Submitted, Verified or Disputed  | Returns the escrowed bounty to you          |
| Delete on-chain bounty | On a real chain: the contract is Expired but its bounty is still open | Deletes the bounty on-chain and refunds you |

### 3.2 Auditor: stake, claim and prove a vulnerability

1. Choose **Auditor** to open the Audit queue (`/auditor`). The open queue lists contracts that
   are open, analysed and, on a real chain, funded.
2. Post the stake. Claiming and PoC uploads stay locked until you hold the required stake: 0.1
   ETH on a real chain, 10,000 simulated units in demo mode (the demo auditor starts with
   5,000). Enter the amount and click **Post stake**.
3. Click **Claim** on a contract. A claim is exclusive for 10 minutes, and the contract page shows
   a countdown.

![Audit queue in demo mode](images/guide/audit-queue-stake-and-claim.png)

_Figure 6. Audit queue in demo mode before staking: the auditor's stake, reputation and claimed
contracts, the Post stake form, and the open queue with its Claim buttons (disabled until the
stake is posted)._

4. On the claimed contract, pick a finding, choose a Foundry test file (`.t.sol`) and click
   **Submit PoC**. On a real stack the test must import the target as
   `import "../src/<filename>";`, as the sample PoC does.

![A claimed contract in demo mode](images/guide/auditor-claimed-contract.png)

_Figure 7. A claimed contract in demo mode: the claim countdown, the unlocked stake gate, the
Report a new finding button, and each finding's Mark false positive and Submit PoC controls._

5. The finding becomes Submitted while the sandbox runs the test. If it passes, the finding
   becomes Verified and the challenge window starts. If it fails, the finding is Rejected.
6. If nobody disputes before the window closes, the finding is marked Paid. On a real chain the
   payout appears under **Payout to withdraw** in your profile, and **Withdraw** collects it. In
   demo mode the payout is simulated and there is nothing to withdraw.

![A verified finding with its status history, in demo mode](images/guide/finding-status-history-verified.png)

_Figure 8. A finding in demo mode after its PoC passed the simulated sandbox: status Verified, and
a status history of Flagged, Submitted, Verified._

Other things an auditor can do:

- **Mark false positive**, for a Slither finding that is not a real problem.
- **Report a new finding**, for a bug Slither missed. Describe it, attach the PoC that proves it
  and click **Submit finding and PoC**. It starts at Submitted and is verified the same way.
- **Withdraw stake**, while it is not locked by an active claim or a finding that still awaits its
  verdict, payout or ruling.

The profile at the top of the Audit queue shows your stake, your reputation and the contracts you
have claimed, so you can return to one.

### 3.3 Developer: dispute a verified finding

If you think a Verified finding is wrong, open the contract, click **Dispute this finding**, type
your reason and click **Submit dispute**. This must happen before the challenge window closes: 30
seconds in demo mode, 60 seconds on the local stack, 600 seconds on the hosted Sepolia
deployment. The card shows the time left. The finding moves to Disputed and the payout is on
hold.

![The dispute form on a Verified finding, in demo mode](images/guide/dispute-form-verified-finding.png)

_Figure 9. The dispute form on a Verified finding in demo mode, with the time left in the
challenge window above it._

### 3.4 Arbiter: resolve a dispute

1. Choose **Arbiter** to open the disputes page (`/arbiter`).
2. Each open dispute shows the developer's challenge next to the auditor's evidence: the finding,
   the PoC file and the sandbox result and log.
3. Click **Rule for auditor** or **Rule against auditor**; on a real chain, confirm the
   transaction in your wallet. Ruling for the auditor
   marks the finding Paid. Ruling against the auditor marks it Rejected and slashes their stake:
   half of it on a real chain, a fixed simulated amount in demo mode.

![Open disputes in demo mode](images/guide/arbiter-dispute-pending.png)

_Figure 10. The arbiter's Open disputes page in demo mode with two pending disputes: the seeded
sample dispute and the one opened in Figure 9._

![A dispute ruled for the auditor, in demo mode](images/guide/arbiter-dispute-ruled-for-auditor.png)

_Figure 11. The same dispute in demo mode after the arbiter ruled for the auditor, under the
"Ruled for auditor" filter, with the ruling time and the arbiter's address._

Back on the developer's contract page, the finding's history now ends in Paid and the contract is
Resolved.

![The finding after the ruling, in demo mode](images/guide/contract-finding-paid-after-ruling.png)

_Figure 12. The developer's view in demo mode after the ruling: contract Resolved, and a status
history of Flagged, Submitted, Verified, Disputed, Paid._

### 3.5 Transactions and confirmations

On a real chain, funding, staking, disputing, ruling, cancelling, refunding and withdrawing are
transactions that you sign. When one confirms, the header shows "Transaction confirmed". On
Sepolia the notice links to the transaction on Sepolia Etherscan; the local Anvil chain has no
explorer, so there is no link. Verdicts and payouts are sent by the platform's operator account
and have no link.

## 4. FAQ and troubleshooting

**Do I need real ETH?**
No. Demo mode moves nothing, the local stack uses Anvil test accounts, and the hosted site uses
Sepolia test ETH from a faucet.

**The demo data disappeared.**
Demo mode keeps its data in the browser tab. Reloading the page, or opening the site in a new tab,
resets the data and the timers. Use the sidebar and the role selector to move around.

**The page says "Could not start the demo".**
The mock API runs in a service worker, which browsers only allow on `localhost` or HTTPS. Open
the app at `http://localhost:3000`, not at a LAN address. If it still appears with `pnpm dev`,
serve the production build as shown under [demo mode](#a-demo-mode-no-backend).

**I can't claim a contract, or the PoC upload is locked.**
Both need the required stake. Post it on the Audit queue page first (step 2 of
[section 3.2](#32-auditor-stake-claim-and-prove-a-vulnerability)). Other messages you may see:

- "You already hold a claim on another contract": finish it, or wait until it is paid, ruled on
  or expires.
- "Someone else already claimed that contract": claims are exclusive for 10 minutes.
- "This bounty isn't funded on-chain yet": the developer has not funded it; try again shortly.

**The Dispute button is gone.**
A finding can only be disputed while it is Verified and its challenge window is open (30 seconds
in demo mode, 60 seconds on the local stack, 600 seconds on the hosted site). After that the
finding is Paid.

**My PoC was rejected.**
On a real stack the sandbox runs the test with Foundry. The file name must end in `.t.sol`, be
non-empty and at most 100 KB, and import the target as `import "../src/<filename>";`. The test
must pass for the finding to be Verified. Demo mode does not run the file.

**"Analysis failed" on my contract.**
The contract did not compile; the compiler's message is shown. Fix the file and submit it again
as a new contract. A failed contract can't be funded or claimed.

**I can't withdraw my stake.**
The stake is locked while you hold an active claim or have a finding awaiting its verdict, payout
or ruling. After a failed PoC it stays locked until the claim lapses.

**"No browser wallet found" on the hosted site.**
Install MetaMask (or another Ethereum wallet) and reload the page.

**"Wrong network: switch your wallet to Sepolia."**
MetaMask is on another chain. Switch it to Sepolia. The app also asks MetaMask to switch when you
connect or send a transaction; approve that prompt.

**I switched accounts in MetaMask and was signed out.**
That is expected. The session belongs to one account. Click **Connect wallet** to sign in with
the new one.

**"Only the arbiter can view and rule on disputes."**
On Sepolia, rulings only work from the arbiter address the contracts were deployed with. Switch
to that account in MetaMask, or ask the team to rule.

**A transaction went through but the step failed in the app.**
Repeat the step. A step that already happened on-chain goes straight to the API call.

**The status did not change right after my transaction.**
On a real chain the API reads contract events back from the chain, and on the hosted site it
stays 3 blocks behind the head, so a status can change a little after the transaction. Pages
refresh on their own every few seconds.

**The hosted site does not respond.**
The Azure environments can be paused to save cost. Contact the team to have one resumed, or use
demo mode or the local stack in the meantime.

**`pnpm stack:demo` fails with "error getting credentials" on WSL.**
Docker Desktop's credential helper is unreachable. The images are public, so run it with an empty
Docker config:

```sh
mkdir -p /tmp/dc && echo '{}' > /tmp/dc/config.json
DOCKER_CONFIG=/tmp/dc pnpm stack:demo
```

**Explanations are just Slither's text on the local stack.**
No LLM is configured. Set `LLM_ENDPOINT`, `LLM_MODEL` and `LLM_API_KEY` in
`workers/analysis/.env` and restart the stack.

More detail: [docs/web.md](web.md) (wallet modes), [the Sepolia runbook](contracts/sepolia.md),
[tests/README.md](../tests/README.md) and the root [README](../README.md).

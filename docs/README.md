# docs/

Team and project documentation lives here: architecture notes, ADRs (architecture
decision records), DevOps runbooks and per-package docs.

The repo's root [README.md](../README.md) stays at the top level because GitHub
shows it on the repo front page. Contributor conventions are in
[CLAUDE.md](../CLAUDE.md).

## Guides

- [User guide](user-guide.md): introduction, getting started (demo mode, local stack, hosted site on Sepolia), a usage walkthrough with screenshots, FAQ and troubleshooting.
- [Developer guide](developer-guide.md): architecture overview, development environment, codebase structure, how to contribute and extend the system.

## Contents

- Packages and services
  - [@bbm/web](web.md): Next.js frontend, `/api` proxy, MSW mocks.
  - [@bbm/api](api.md): Fastify API, contract upload endpoints, Postgres and migrations.
  - [@bbm/shared](shared.md): shared Zod schemas and the generated JSON Schema files.
  - [workers/](workers.md): non-TypeScript services (`workers/analysis`).
  - [contracts/](contracts/overview.md): Foundry smart-contract project.
    - [Foundry setup](contracts/foundry-setup.md): installing Foundry and building and testing `contracts/`.
    - [Sepolia runbook](contracts/sepolia.md): deploying to Sepolia and running the API and the web app (MetaMask) against it.
- [testing/](testing/README.md): JUnit XML and coverage reports, where CI uploads them and how to produce them locally.
  - [Milestone 5 results](testing/m5-results.md): tests added, counts, coverage, CI evidence, bugs found and fixed, known limitations.
  - [Milestone 5 test cases](testing/m5-test-cases.md): every end-to-end and chain integration scenario with expected and actual results.
- [adr/](adr/): architecture decision records.
  - [ADR 0001: Azure environment topology](adr/0001-azure-environment-topology.md): AKS per env, data/compute split, OIDC, pinned stack interfaces (its ACA ephemeral envs are superseded by ADR 0002).
  - [ADR 0002: AKS for every environment, Azure DNS and one-command bring-up](adr/0002-aks-everywhere-and-azure-dns.md): test cluster with CI/preview namespaces, DNS zones, cert-manager TLS, `infra/up.sh` / `infra/down.sh`.
  - [ADR 0003: Shared subscription, isolated by resource group, one region](adr/0003-shared-subscription-isolation.md)
  - [ADR 0004: PoC sandbox and analysis service on AKS](adr/0004-poc-sandbox-on-aks.md)
- [superpowers/specs/](superpowers/specs/): design specs for the [analysis pipeline](superpowers/specs/2026-10-19-analysis-pipeline-design.md), the [on-chain lifecycle](superpowers/specs/2026-10-20-onchain-lifecycle-design.md) and the [PoC sandbox on AKS](superpowers/specs/2026-11-05-sandbox-aks-design.md); the matching implementation plans are in [superpowers/plans/](superpowers/plans/).
- [devops/](devops/README.md): Azure infrastructure, deployment and operations.
  - [Architecture](devops/architecture.md): diagrams of the layers, identity flow and request path.
  - [Environment lifecycle](devops/env-lifecycle.md): powering test, staging and prod on and off; CI and preview namespaces.
  - [Continuous deployment](devops/cd.md): green `main` builds go to staging, then to prod after approval.
  - [Cost](devops/cost.md): estimated monthly cost per environment and power state.
  - [Azure bootstrap](devops/azure-bootstrap.md): bring-up with `infra/up.sh`, teardown with `infra/down.sh`.
  - [Switching accounts or domains](devops/switching-accounts.md): moving to another subscription or DNS zone.

Elsewhere in the repo:

- [tests/README.md](../tests/README.md): test tiers and running the system tests.
- [infra/terraform/README.md](../infra/terraform/README.md): Terraform layout, `tf.sh`, state model.
- [deploy/helm/README.md](../deploy/helm/README.md): Helm chart and values layering.
- [workers/analysis/README.md](../workers/analysis/README.md): analysis worker development.
- [workers/sandbox/README.md](../workers/sandbox/README.md): the offline Foundry image PoCs run in.
- [uml/](../uml/): class, sequence and component/deployment diagrams (Mermaid + PNG).

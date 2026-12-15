# Full teardown and bringing it back

The Azure footprint was taken down completely on 2026-12-14 (finished 00:33 UTC on the 15th; `infra/down.sh --all`): all three
environments, the shared layer, bootstrap, the GitHub variables and Environments. This page records
what existed, what was saved, and how to bring everything back. The general runbooks it leans on
are [azure-bootstrap.md](azure-bootstrap.md) and [switching-accounts.md](switching-accounts.md).

## What existed

| Layer     | Region      | Resources                                                                             |
| --------- | ----------- | ------------------------------------------------------------------------------------- |
| bootstrap | `eastus2`   | tfstate account, every `rg-bbm-*` group, `gh-bbm-*` OIDC apps, the DNS zones          |
| global    | `eastus2`   | ACR (all images), shared Log Analytics, shared Key Vault                              |
| test      | `eastus2`   | AKS, Key Vault, storage. No Postgres server (CI namespaces used throwaway in-cluster) |
| staging   | `centralus` | AKS, PostgreSQL 16 Flexible Server, Key Vault, storage                                |
| prod      | `centralus` | AKS, PostgreSQL 16 Flexible Server, Key Vault, storage                                |

Last deployed images: staging `sha-9625bae`, prod `sha-01c5ee7` (both are commits on `main`; the
images went with the ACR, CI rebuilds them). The DNS zone (`dns_zone_name`), the regions, the alert
address and the reviewer ids stay in `infra/terraform/envs/**`; the per-tenant fields there were
reset to placeholders by `down.sh`.

Not in Azure, so untouched: the Sepolia contracts prod pointed at (addresses in
`deploy/helm/bbm/values-prod.yaml`, runbook in [sepolia.md](../contracts/sepolia.md)).

Three things went wrong on the way and are worth knowing for the next teardown:

- **A paused cluster can't be destroyed.** `test` was paused, and Azure refuses to delete a node
  pool on a stopped cluster. Start it first (`az aks start`, or Env power `resume`), then re-run
  `down.sh`.
- **The bootstrap destroy can fail once with `ScopeLocked`.** Terraform deletes the lock on the
  state account and the role assignments under it in the same run, and Azure may not have
  registered the lock's removal yet. By then the run has also removed your own access to the state
  container, so a plain re-run fails at `bootstrap init` with a 403. The bootstrap state is already
  pulled to `stacks/bootstrap/terraform.tfstate`; finish from it with
  `TFSTATE_RG=rg-does-not-exist infra/down.sh --subscription <guid> --all`, which skips the remote
  state and destroys bootstrap from the local copy.
- That last form skips the Key Vault purge, so purge the vaults by hand:
  `az keyvault list-deleted --resource-type vault`, then `az keyvault purge -n <name> -l <region>`.

Afterwards the subscription held no `rg-bbm-*` group, no soft-deleted `kv-bbm-*` vault, no
`gh-bbm-*` app registration (they were also removed from the Entra recycle bin) and no `BBM *`
custom role. The NS records for the zone at the parent domain's DNS host are not managed from
here; delete them by hand.

## GitHub Actions

The three workflows with a `schedule:` trigger were disabled (`gh workflow disable`), so nothing
runs nightly against infrastructure that is gone: `env-power.yml`, `infra-janitor.yml` and
`integration-azure.yml`. Disabling `integration-azure.yml` also stops its push-to-`main` runs, and
with them CD, which is triggered by it. The runs that were still waiting for an approval (a CD prod
promotion, a Terraform apply, an Infra janitor image purge) were cancelled. The other Azure
workflows stay enabled and skip green while the repo variables are missing. `ci.yml` is unaffected.

The repo secret `DISCORD_WEBHOOK_URL` (approval and CD notifications) was deleted as well; the
workflows skip the notification without it. To get notifications back, create a new webhook in
Discord and run `gh secret set DISCORD_WEBHOOK_URL`.

## What was saved

Kept outside the repo by the person who ran the teardown (they contain user data; never commit
them), in a `bbm-backups/2026-12-14/` directory:

| File                      | Content                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `bbm-<env>.dump`          | `pg_dump -Fc --no-owner --no-acl` of database `bbm` (staging, prod)       |
| `bbm-<env>.sql.gz`        | the same as plain SQL                                                     |
| `bbm-<env>.rowcounts.txt` | server version, size and per-table row counts at dump time                |
| `helm-values-<env>.yaml`  | `helm get values bbm` (user-supplied values; no secret values)            |
| `sources-<env>/`          | the `sources` blob container (uploaded contracts and PoCs; staging, prod) |

Both dumps were restored into a scratch PostgreSQL and the row counts compared before anything was
destroyed. The test env had no database and an empty `sources` container.

**No secret values were saved.** Every key the deployment used is treated as revoked; issue new
ones on bring-up (see below).

## Bringing it back

1. **Bring up the infrastructure** as in [azure-bootstrap.md](azure-bootstrap.md) (about an hour):

   ```sh
   az login                         # add --tenant <id> if needed
   export CLOUDFLARE_API_TOKEN=...  # optional: writes the NS records
   infra/up.sh --subscription <guid> --prod
   ```

   The zone and the regions are still in the tfvars. If the subscription differs, read
   [switching-accounts.md](switching-accounts.md) section 3 first (node sizes, quota, the regions
   where PostgreSQL Flexible Server may be created). The zone gets new Azure name servers, so the
   NS records at the parent domain must be replaced either way.

2. **Commit what `up.sh` rewrote** (bootstrap runbook section 9) and re-add Environment reviewers
   if needed (section 11).

3. **Issue new secrets and set them** (they never enter Terraform state):

   | Secret                              | Vault                | Where a new one comes from                                                    |
   | ----------------------------------- | -------------------- | ----------------------------------------------------------------------------- |
   | `llm-api-key`                       | each env vault       | the LLM resource behind `LLM_ENDPOINT` in `values-<env>.yaml` (bootstrap §10) |
   | `sepolia-rpc-url`                   | shared vault         | an Alchemy/Infura project (bootstrap §12)                                     |
   | `sepolia-deployer-key`              | shared vault         | a funded Sepolia account (bootstrap §12)                                      |
   | `chain-operator-key`                | prod vault           | the deployer/operator account ([sepolia.md](../contracts/sepolia.md))         |
   | `session-secret`                    | prod vault           | generate a new random value ([sepolia.md](../contracts/sepolia.md))           |
   | `database-url`, `pg-admin-password` | staging, prod vaults | nothing to do: Terraform generates them with the new servers                  |

   The contracts on Sepolia only accept the operator account they were deployed with. With a new
   operator key, redeploy the contracts (`contracts-deploy.yml`) and update the addresses in
   `values-prod.yaml`; in that case start prod from an empty database rather than the dump, since
   the dumped rows and indexer checkpoint refer to the old contracts.

4. **Re-enable the scheduled workflows**, after `up.sh` has recreated the repo variables and
   Environments, and before merging the PR from step 2:

   ```sh
   for w in env-power.yml infra-janitor.yml integration-azure.yml; do gh workflow enable "$w"; done
   ```

   CD only follows a push-triggered `integration-azure.yml` run. If the PR was merged while the
   workflow was still disabled, dispatch `integration-azure.yml` on `main` by hand and then run
   `deploy.yml` with its `sha-<7>` tag for staging and prod.

5. **Deploy:** wait for a green `integration-azure.yml` run on `main`, then let CD (or
   `deploy.yml` with its `sha-<7>` tag) deploy staging and prod (bootstrap section 13). The
   chart's migration Job creates the schema in the empty database on install.

6. **Restore the data** (optional). PostgreSQL has no public access, so restore through a pod in
   the cluster. Start the pod while the api is still running: on staging and prod the
   `bbm-secrets` Secret is synced from Key Vault only while a pod (the api) mounts it, and the
   restore pod reads `DATABASE_URL` from it when it starts. Then scale the writers down:

   ```sh
   eval "$(infra/terraform/scripts/env-region.sh prod)"     # sets COMPUTE_RG, CLUSTER, DATA_RG
   az aks get-credentials -g "$COMPUTE_RG" -n "$CLUSTER" && kubelogin convert-kubeconfig -l azurecli
   NS=bbm ACR=$(infra/terraform/scripts/tf.sh global global output -raw acr_login_server)
   kubectl -n $NS run bbm-restore --restart=Never \
     --image "$ACR/mirror/postgres:16-alpine" \
     --labels app.kubernetes.io/name=bbm,app.kubernetes.io/instance=bbm,app.kubernetes.io/component=migrations \
     --overrides '{"spec":{"containers":[{"name":"bbm-restore","image":"'"$ACR"'/mirror/postgres:16-alpine","command":["sleep","3600"],"env":[{"name":"DATABASE_URL","valueFrom":{"secretKeyRef":{"name":"bbm-secrets","key":"database-url"}}}]}]}}'
   kubectl -n $NS wait --for=condition=Ready --timeout=180s pod/bbm-restore
   kubectl -n $NS scale deploy bbm-api bbm-analysis --replicas=0
   kubectl -n $NS exec -i bbm-restore -- sh -c \
     'pg_restore -d "$DATABASE_URL" --clean --if-exists --no-owner --no-acl --single-transaction' \
     < bbm-prod.dump
   kubectl -n $NS delete pod bbm-restore
   ```

   Then redeploy the env (`deploy.yml` with the current `sha-<7>` tag). That brings the api and
   the worker back and runs the migration Job, which applies whatever `main` has gained since
   the dump; on staging and prod the api does not migrate on boot, so scaling it back up by hand
   is not enough.

   The `migrations` component label is what lets the pod through the namespace's default-deny
   egress policy to PostgreSQL. `mirror/postgres:16-alpine` must have been imported into the new
   ACR (`deploy/helm/README.md`). Compare the result with `bbm-<env>.rowcounts.txt`.

   Then upload the sources the rows refer to (`contracts.source_reference` is the blob path). You
   need Storage Blob Data Contributor on the env's storage account:

   ```sh
   SA=$(az storage account list -g "$DATA_RG" --query '[0].name' -o tsv)
   az storage blob upload-batch --account-name "$SA" -d sources -s sources-prod --auth-mode login
   ```

   The same pod pattern with `pg_dump "$DATABASE_URL" -Fc --no-owner --no-acl` is how the dumps
   were taken.

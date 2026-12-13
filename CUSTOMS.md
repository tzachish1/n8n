# CUSTOMS.md — Fork Customization Ledger

This file is the single source of truth for what this fork adds on top of
upstream `n8nio/n8n`. Start here for every upgrade.

## How to use this file during an upgrade

1. Read the **Upgrade procedure** at the bottom.
2. For each active section, check that the listed files still exist upstream
   (renames break rebases silently) and that the runtime contract still holds.
3. Add new customizations here in the same PR that introduces them.
4. Keep the **Baseline tags** table and every commit SHA current.

## Baseline tags

Always branch from the upstream release tag, never from upstream `master`.

| Fork branch | Upstream tag | Commits | Notes |
|---|---|---:|---|
| `feat/upgrade-to-n8n-3.5.6` (current) | `n8n@3.5.6` | 12 | 10 feature commits (§1 migration, §2, §3, §4, §5, §9, §10, §11, §12, §13), `chore(upgrade-3.5.6)`, and one `docs(upgrade)` commit. Node Governance (§1) is retired: upstream `type-availability-policies` replaces it and a one-time data migration moves old data. The CI trim (§8) is also retired. Node `>=24.0.0`, `pnpm@12.4.2`, `oxlint` and `vitest` replace the older lint and test tools. |
| `feat/upgrade-to-n8n-2.35.7` | `n8n@2.35.7` | 12 | Retired §8 (CI trim). Migration index files became generated. `axios` imports moved to `OutboundHttp`. Backup tag: `backup/pre-upgrade-3.5.6`. |
| `feat/upgrade-to-n8n-2.13.3` … `2.34.6` | `n8n@2.13.3` … `n8n@2.34.6` | 7–13 | Older cycles. Each cycle kept one commit for each feature area. Pre-squash history is in `backup/pre-*` tags. Notable steps: §3 audit emits and `scopesInstanceRoleClaimName` moved upstream (2.26.8); §3 Azure roles-array dropped for upstream expression mapping (2.34.6); §11/§12 front-end connect-gating deferred to upstream Quick Connect (2.34.6). |

## Commit-structure convention

Each feature area is one commit. Future upgrades cherry-pick one commit for each
customization and revert one area with one command. Fold mid-cycle fixes into
the feature commit that owns the file. Keep exactly one `chore(upgrade-X.Y.Z)`
commit and exactly one `docs(upgrade)` commit. Before a re-squash, create
`backup/pre-squash-X.Y.Z`. After it, check that `git rev-parse 'HEAD^{tree}'` is
unchanged.

## Customization catalogue

### Commits on `feat/upgrade-to-n8n-3.5.6`

| # | Section | SHA | Subject |
|--:|---|---|---|
| 1 | §1 migration | `4987f3d99f1` | `feat(db): migrate legacy node governance data to type availability policies` |
| 2 | §2 | `e96aba6ec10` | `feat(external-secrets): add Akeyless provider with subfolder support and log redaction` |
| 3 | §3 | `1b501b64f96` | `feat(sso-oidc): harden Azure Entra direct-claim provisioning, ID-token userinfo fallback, and logout state reset` |
| 4 | §4 | `6b178640228` | `feat(nodes-langchain): add Azure API Management (APIM) and approvedModels support for Microsoft Foundry / Azure OpenAI` |
| 5 | §5 | `197e6629ec2` | `feat(core): add execution_mode and project_id labels to Prometheus metrics plus Docker Nexus/proxy bake adaptations` |
| 6 | §9 | `19b1dcd4ba0` | `feat(dynamic-credentials): add programmatic credential seeding endpoint` |
| 7 | §10 | `436975549d7` | `feat(sso-oidc)!: implement OIDC-driven Microsoft Graph credential seeding (Phase 1-2d)` |
| 8 | §11 | `0d4967b9e61` | `feat(dynamic-credentials): generic SaaS OAuth2 resolver with hybrid fallback` |
| 9 | §12 | `730c0fc56c8` | `feat(dynamic-credentials): allow self-manual-reveal redaction and stamp manual execution user` |
| 10 | §13 | `c68ab741726` | `feat(Webhook Node): support multiple public keys for JWT auth` |
| 11 | §6 | `4f90807aef7` | `chore(upgrade-3.5.6): repo hygiene and upgrade scaffolding` |
| 12 | §7 | (this commit) | `docs(upgrade): CUSTOMS.md customization ledger and upgrade procedure for n8n@3.5.6` |

### 1. Node Governance — RETIRED (historical note)

Upstream now ships `type-availability-policies`. The fork's Node Governance
code is gone. Only a one-time data migration stays.

- **Commit 1:** `4987f3d99f1`.
- **Migration:** `packages/@n8n/db/src/migrations/common/1796300000000-MigrateNodeGovernanceToTypeAvailabilityPolicies.ts`
  (class `MigrateNodeGovernanceToTypeAvailabilityPolicies`). A SQLite subclass in
  `.../migrations/sqlite/` runs it through `withFKsDisabled`.
- **Behaviour:** converts legacy `node_governance_*` rows into upstream
  `type_availability_policy` scopes and attachments. Legacy tables, the
  `project.governanceDefaultBehavior` column, and legacy settings are kept
  intact in this release so older fork instances survive rolling upgrades;
  schedule their destructive drop in the next release after pre-3.5.6 pods
  are drained.
- **Moved:** the §1 logout-state reset in `app/init/index.ts` now belongs to §3.
- **Tests:** `.../migrations/__tests__/1796300000000-migrate-node-governance-to-type-availability-policies.test.ts`.
- **Upgrade rule:** keep the migration slot `1796300000000` free upstream. If
  upstream takes it, renumber and update both generated indexes. Do not restore
  Node Governance UI or enforcement code.

### 2. Akeyless External Secrets Provider

**What.** Adds Akeyless as an external-secrets backend. **Commit 2:** `e96aba6ec10`.

**Key files**
- `packages/cli/src/modules/external-secrets.ee/providers/akeyless.ts` and `__tests__/akeyless.test.ts`
- `packages/cli/src/modules/external-secrets.ee/external-secrets-providers.ee.ts` (registers `akeyless`)
- `packages/@n8n/api-types/src/schemas/secrets-provider.schema.ts` (`'akeyless'` in the union)
- `packages/frontend/editor-ui/src/features/integrations/externalSecrets.ee/assets/images/akeyless.svg` and the two provider image components

**Runtime contract**
- Provider name: `akeyless`. Static and dynamic secrets and nested folders work.
- HTTP uses `OutboundHttp` with `useDefaultSsrfPolicy: 'unsafe'` (operator-configured gateway URLs) and an explicit request timeout. `axios` is not used.
- Logs contain method, URL and status only. Never log a response `body` or `data`.
- A 5xx response keeps the previous secrets snapshot. It does not clear the cache.
- The folder walk is bounded (depth and node count).
- `formatSecretPath` builds secret paths for nested folders.

**Upgrade checklist**
- Follow upstream changes to the `SecretsProvider` interface.
- Keep `'akeyless'` in the schema union.
- Keep log redaction. A regression leaks secrets to container logs.

### 3. OIDC / SSO Provisioning Hardening (Azure Entra)

**What.** Hardens Azure Entra OIDC login and provisioning. **Commit 3:** `1b501b64f96` (a single commit that includes all later fixes).

**Key files**
- `packages/cli/src/modules/sso-oidc/oidc.service.ee.ts` and `__tests__/oidc.service.ee.test.ts`
- `packages/cli/src/modules/provisioning.ee/provisioning.service.ee.ts` and its test
- `packages/frontend/editor-ui/src/app/init/index.ts` (was `app/init.ts`)
- `packages/frontend/@n8n/stores/src/*` (auth and SSO stores that the logout reset touches)

**Behaviour**
- Direct-claim provisioning reads the instance role and project roles from the configured claims. Fallback order: ID token, then access token claims.
- **Userinfo fallback.** `userInfoFromIdTokenClaims` returns the full ID-token claims. Both `loginUser` and `processTestCallback` use it. So `email_verified` and `isPerson` checks still apply on the fallback path. A userinfo failure logs `warn` with a safe-stringified cause.
- `PersonRepository` and 12 upstream dependencies are now injected into the OIDC service. Check the constructor argument count after each cherry-pick.
- **Logout reset.** `app/init/index.ts` sets `state.initialized = false` on logout. A register-hooks-once guard stops duplicate hook registration after a second login.
- Upstream owns the `user-logged-in` and `user-login-failed` emits, `scopesInstanceRoleClaimName` and expression role mapping. The fork has none of those. After the cherry-pick, `emit('user-logged-in'` must appear exactly once in `oidc.controller.ee.ts`.

**Recommended Azure Entra settings.** Use `scopesName = api://<client-id>/.default` and `prompt = select_account`. Do not use `prompt: consent` for an app that requests a token for itself (`AADSTS90009`). If the roles claim is missing only from the ID token, set `requestedAccessTokenVersion: 2` and add `roles` as an optional ID-token claim in Azure.

### 4. Microsoft Foundry / Azure OpenAI APIM (nodes-langchain)

**What.** Lets `LmChatAzureOpenAi` route through Azure API Management and adds an approved-model list. **Commit 4:** `6b178640228`.

**Key files** (under `packages/@n8n/nodes-langchain/`)
- `credentials/AzureOpenAiApi.credentials.ts`, `credentials/AzureEntraCognitiveServicesOAuth2Api.credentials.ts`
- `nodes/llms/LmChatAzureOpenAi/LmChatAzureOpenAi.node.ts`, `credentials/apim.ts`, `credentials/oauth2.ts`, `methods/searchModels.ts`
- Tests in `nodes/llms/LmChatAzureOpenAi/__tests__/` (`LmChatAzureOpenAi.node.test.ts`, `api-key.handler.test.ts`, `oauth2.handler.test.ts`)

**Behaviour**
- API versions `v1` and `v1.1` are supported.
- APIM routing has three shapes: classic, foundry and anthropic.
- A fetch wrapper adds gateway headers and query parameters at request time. They are never part of the LangChain client config, so `toJSON()` never serializes them.
- `approvedModels` filters the list in `searchModels.ts`.
- Entra token handling covers v1 and v2 tokens. Token requests use the `ssrfBridge`.
- APIM base URLs must use HTTPS. Loopback hosts are the only exception.

**Upgrade checklist.** Upstream ships a subset of these credentials (a `Resource Name` field only). On conflict keep the fork superset and layer upstream's fields on top. Re-run the node tests.

### 5. Prometheus labels and Docker build adaptations

**What.** Adds `execution_mode` and `project_id` labels to event-bus metrics, and adapts the Docker build for the corporate Nexus and proxy. **Commit 5:** `197e6629ec2`.

**Key files**
- `packages/cli/src/metrics/prometheus/event-bus-metrics.service.ts` and `__tests__/event-bus-metrics.service.test.ts` (moved from `prometheus-metrics.service.ts`)
- `packages/@n8n/config/src/configs/endpoints.config.ts` (metric label flags)
- `docker/docker-bake.hcl` (targets and Nexus/proxy args), `docker/images/n8n/Dockerfile`, `docker/images/runners/Dockerfile`
- `scripts/dockerize-n8n.mjs`

**Metrics contract**
- Labels apply to `n8n_audit_workflow_executed_total`, `n8n_node_started_total` and `n8n_node_finished_total`.
- `hookFunctionsNodeEvents(hooks, projectId?)` passes the project id. A process-local `workflowProjectCache` fills in a missing `projectId`. The first webhook run after a restart can still show `project_id="unknown"`. Filter it with `{project_id!="unknown"}`.
- Every label flag defaults to `false`. A smoke test needs `N8N_METRICS=true`, `N8N_METRICS_INCLUDE_MESSAGE_EVENT_BUS_METRICS=true`, `N8N_METRICS_INCLUDE_WORKFLOW_ID_LABEL=true`, `N8N_METRICS_INCLUDE_EXECUTION_MODE_LABEL=true`, `N8N_METRICS_INCLUDE_PROJECT_ID_LABEL=true` and `N8N_METRICS_INCLUDE_NODE_TYPE_LABEL=true`, and one executed workflow (counters are lazy).

**Docker contract**
- `docker-bake.hcl` carries the fork targets and Nexus/proxy args.
- `isolated-vm` builds with `node-gyp -j 1`. Parallel compiles race on Apple-Silicon builders.
- The n8n image flattens through `FROM scratch` and `COPY --from=base / /`.
- `runners/Dockerfile` uses `curl -fsSL`.
- `dockerize-n8n.mjs` forwards proxy settings to the build and passes driver-aware push flags. Keep upstream's buildx-driver detection on conflict and layer fork edits on top.
- Always run `node scripts/build-n8n.mjs` before `dockerize-n8n.mjs`. The latter packs `./compiled/` as it is.

### 6. Repo hygiene / upgrade scaffolding

**Commit 11:** `4f90807aef7` — `chore(upgrade-3.5.6): repo hygiene and upgrade scaffolding`.
Adds `.gitignore` filters for build and upgrade logs (`*.log`, `.pnpm-store/`, `backups/`) and `scripts/find-empty-test-packages.mjs`. This commit is regenerated for each upgrade, not cherry-picked. Lockfile refreshes go in their own commit.

### 7. Docs — CUSTOMS.md

**Commit 12:** `docs(upgrade): CUSTOMS.md customization ledger and upgrade procedure for n8n@3.5.6`. Also carries `Credential-Seeding-Guide.md` and `Dynamic-Credentials-Guide.md`. Exactly one docs commit exists for each upgrade. Fold later edits into it. Do not restore `RESUME.md` (old 2.22.4 to 2.25.7 notes).

### 8. CI workflow trim — RETIRED

Dropped at 2.35.7. Actions are disabled on the fork, so the trim only caused
conflicts. `.github/` is byte-identical to the upstream tag. The old state is in
`backup/pre-ci-trim-drop-2.35.7`. Do not re-add it.

### 9. Dynamic Credential Seeding Endpoint (`/seed`)

**What.** A programmatic endpoint to seed per-user dynamic credentials. **Commit 6:** `19b1dcd4ba0`.

**Key files** (under `packages/cli/src/modules/dynamic-credentials.ee/`)
- `credential-seed.controller.ts`, `services/credential-resolver-workflow.service.ts`, `dynamic-credentials.module.ts`
- Tests: `__tests__/credential-seed.controller.test.ts`, `packages/cli/test/integration/dynamic-credentials.ee/credential-seed.api.test.ts`

**Behaviour**
- Session callers need `credential:update` access to the target credential. Server-to-server (sessionless) callers must supply the configured `N8N_DYNAMIC_CREDENTIALS_ENDPOINT_AUTH_TOKEN` (if unset, sessionless calls are rejected) and are restricted to any configured project/credential allowlist (`N8N_DYNAMIC_CREDENTIALS_SEED_ALLOWED_PROJECTS` / `N8N_DYNAMIC_CREDENTIALS_SEED_ALLOWED_CREDENTIALS`). The resolver binding is validated (the credential must be bound to the resolver in the request).
- A missing credential, a missing binding and a denied caller all return the same 404 body. The response does not reveal which case happened.
- Check `dynamic-credentials.module.ts` for literal conflict markers after each cherry-pick (this broke once).
- See `Credential-Seeding-Guide.md` for request shapes.

### 10. OIDC Self-Seeding for Microsoft Graph

**What.** Seeds Microsoft Graph dynamic credentials at OIDC login (Phase 1 to 2d), with an optional webhook lazy-seed (off by default). **Commit 7:** `436975549d7` (breaking change).

**Key files**
- `packages/cli/src/modules/sso-oidc/oidc.service.ee.ts`, `services/graph-token-exchanger.service.ts`, `services/oidc-webhook-seeder.service.ts` and their tests
- `packages/@n8n/db/src/migrations/common/1796300000001-AddOidcSeedSourceToCredentialResolver.ts` (generated indexes are not tracked; see `packages/@n8n/db/scripts/generate-migration-index.mjs`)
- `packages/frontend/editor-ui/src/features/resolvers/components/CredentialResolverEditModal.vue` and its test
- `packages/@n8n/config/src/configs/endpoints.config.ts` (metric flags)

**Behaviour**
- `PersonRepository.createPersonWithProjectAndAuthIdentity` creates the user, personal project and auth identity in one transaction.
- `OAuth2MetadataHttpClient` fetches discovery and JWKS documents through `OutboundHttp`.
- The resolver reads `expectedAudience`. The legacy `audience` field is a fallback.
- The token exchange runs before user lookup or creation. A failed exchange does not create users.
- Seeding runs only when OIDC login is enabled (`isLoginEnabled()`).
- Users link by `email` only.
- `negativeCache` is bounded in size.
- A lazy-seed Prometheus metric counts webhook seeds.
- The migration slot `1796300000001` must stay free upstream.

### 11. Generic SaaS OAuth2 Dynamic Credentials

**What.** A generic OAuth2 resolver with a hybrid fallback credential. **Commit 8:** `0d4967b9e61`.

**Key files** (under `packages/cli/src/modules/dynamic-credentials.ee/`)
- `credential-resolvers/oauth-credential-resolver.ts`, `errors/credential-resolver-fallback-available.error.ts`
- `services/credential-resolver.service.ts`, `services/dynamic-credential.service.ts` and tests

**Behaviour**
- `fallbackCredentialId` is validated on save and again at runtime. It must match the credential type, the resolver project and global scoping.
- Resolution order: resolver miss, then lazy seed, then fallback.
- A fallback miss rethrows the identifier error, not a generic one.
- An in-process cache (60 s) holds fallback lookups. Updates and deletes invalidate it. A `WeakMap` memoizes per-execution work.
- Using a fallback emits the `dynamic-credential-fallback-used` audit event.
- Upstream owns `editor-execution-context.ts` and front-end connect-gating. Do not restore `canConnectResolvableCredential` or `workflowHasIdentityProvidingTrigger`.

### 12. Dynamic credentials on manual runs and self-manual-reveal

**What.** Lets a user see their own dynamic-credential data on a manual run. **Commit 9:** `730c0fc56c8`.

**Key files**
- `packages/cli/src/modules/redaction/executions/execution-redaction.service.ts` (`canRevealDynamicCredentialsExecution`, `isSelfManualReveal`)
- `packages/cli/src/modules/redaction/dynamic-credentials-context-hook.ts`
- `packages/cli/src/modules/dynamic-credentials.ee/context-establishment-hooks/http-header-extractor.ts`, `slack-signature-extractor.ts`
- `packages/workflow/src/execution-context.ts`
- `packages/cli/src/execution-lifecycle/execution-lifecycle-hooks.ts` (`hookFunctionsStampManualUser`, regular main)

**Behaviour**
- `isSelfManualReveal` needs `identityIsTriggeringUser === true` and `executedByUserId === undefined`.
- `hookFunctionsStampManualUser` stamps the manual-run user in the regular main path.
- Upstream owns `n8nAuthCookie`, test-webhook forwarding and `SupplyDataContext`. The fork keeps none of these.
- This feature was silently dropped once during a cherry-pick (2.34.6). Run the audit greps below after every upgrade.

### 13. Webhook Node — multiple public keys for JWT auth

**What.** The Webhook node accepts several PEM public keys for JWT auth. **Commit 10:** `c68ab741726`.

**Key files:** `packages/nodes-base/nodes/Webhook/utils.ts` and its tests.

**Behaviour**
- `splitPemBlocks` splits the key field into PEM blocks.
- `algorithms` is pinned in the verify options.
- `recordConsumedAuth` runs outside the try/catch, so a recording error does not turn a valid token into a failure.

## Upgrade procedure (repeatable)

```mermaid
flowchart TD
    A[Pick target tag n8n@X.Y.Z] --> B[git checkout -b feat/upgrade-to-n8n-X.Y.Z n8n@X.Y.Z]
    B --> C[Cherry-pick the 10 feature commits in order]
    C --> D[pnpm install --frozen-lockfile]
    D --> E[pnpm build]
    E --> F[typecheck and lint, package by package]
    F --> G[Targeted tests]
    G --> H[build-n8n.mjs, dockerize-n8n.mjs]
    H --> I[Manual smoke]
    I --> J[Re-squash, chore commit, docs commit]
```

1. **Pick a tag.** `git tag | grep n8n@`. Never upgrade from upstream `master`.
2. **Branch.** `git fetch origin --tags && git checkout -b feat/upgrade-to-n8n-X.Y.Z n8n@X.Y.Z`.
3. **Cherry-pick the feature commits in order.** Use `LEFTHOOK=0`. Re-resolve SHAs from the previous branch with `git log --oneline --reverse n8n@<PREV>..feat/upgrade-to-n8n-<PREV>`. These are the 3.5.6 SHAs:
   ```bash
   git cherry-pick 4987f3d99f1   # §1  migration of legacy governance data  (check slot 1796300000000)
   git cherry-pick e96aba6ec10   # §2  Akeyless                              (LOW)
   git cherry-pick 1b501b64f96   # §3  OIDC provisioning hardening           (MEDIUM)
   git cherry-pick 6b178640228   # §4  Foundry / Azure OpenAI APIM           (LOW)
   git cherry-pick 197e6629ec2   # §5  Prometheus labels + Docker bake       (MEDIUM)
   # §6 chore and §7 docs are regenerated, not picked. §8 is retired.
   git cherry-pick 19b1dcd4ba0   # §9  /seed endpoint                        (MEDIUM)
   git cherry-pick 436975549d7   # §10 OIDC Graph seeding                    (MEDIUM, migration slot)
   git cherry-pick 0d4967b9e61   # §11 generic OAuth2 resolver               (VERY HIGH)
   git cherry-pick 730c0fc56c8   # §12 self-manual-reveal                    (MEDIUM)
   git cherry-pick c68ab741726   # §13 Webhook multi-key JWT                 (LOW)
   ```
   Skip §1 when the instance never ran Node Governance and the target tag already holds the policy tables.
4. **Migration indexes.** `packages/@n8n/db/src/migrations/{sqlite,postgresdb}/index.ts` are generated and gitignored. On conflict take upstream's side. `packages/@n8n/db/scripts/generate-migration-index.mjs` regenerates them.
5. **Lockfile.** If `pnpm install --frozen-lockfile` fails, run `pnpm install --no-frozen-lockfile` and commit `pnpm-lock.yaml` in a separate commit. Do not edit `package.json` files by hand.
6. **Build.** `pnpm build > build.log 2>&1; tail -n 20 build.log`. Build `@n8n/i18n` before type checks when `en.json` changed.
7. **Typecheck and lint.** Run them for the changed packages one at a time. `pnpm lint` on the whole repo can run out of memory: use `NODE_OPTIONS="--max-old-space-size=8192" pnpm --filter <pkg> lint`.
8. **Tests.** Run the fork test files with `pnpm test <file> --maxWorkers=1`. Use `pnpm exec turbo run test --affected --concurrency=1 --continue` for a wide run. Find empty-test packages with `node scripts/find-empty-test-packages.mjs`.
9. **Pack.** Run in the foreground: `rm -rf compiled dist/task-runner-javascript && node scripts/build-n8n.mjs > build-pack.log 2>&1`. Then restore in-place edits: `git checkout -- package.json packages/cli/package.json packages/frontend/@n8n/chat/package.json packages/frontend/@n8n/design-system/package.json packages/frontend/editor-ui/package.json`.
10. **Docker.** `node scripts/dockerize-n8n.mjs --tag X.Y.Z --platform linux/arm64 > docker-build.log 2>&1`. Build from the fork branch, not `master`. Targets and base pins are in `docker/docker-bake.hcl`.
11. **Smoke.** See the checklist below.
12. **Re-squash.** Tag `backup/pre-squash-X.Y.Z`. Save `git rev-parse 'HEAD^{tree}'`. Fold each fix into the feature commit that owns the file. Check that the tree hash is unchanged. Then add the `chore(upgrade-X.Y.Z)` and `docs(upgrade)` commits.
13. **Update this file.** Update the baseline table, the commit table, the SHAs in step 3 and any lessons.
14. **Push** and open a draft PR unless told otherwise.

### Upstream-adoption audit (run before every cherry-pick)

Check whether upstream adopted a customization. Grep the exact target tag, not `master`.

```bash
T='n8n@X.Y.Z'
git fetch upstream "refs/tags/$T:refs/tags/$T" --no-tags

# Toolchain pins (3.5.6: Node >=24.0.0, pnpm@12.4.2, oxlint, vitest)
git show "$T:package.json" | grep -nE '"node"|"pnpm"|packageManager|oxlint|vitest'

# §1 upstream policy tables and the migration slot
git ls-tree -r --name-only "$T" -- packages/@n8n/db/src/migrations/common | grep -E 'TypeAvailabilityPolicy|1796300000000'

# §2 Akeyless — fork only (expect 0 hits)
git grep -lE 'akeyless' "$T" -- packages/cli/src/modules/external-secrets.ee

# §3 logout reset and upstream emits (expect upstream non-zero for emits)
git show "$T:packages/frontend/editor-ui/src/app/init/index.ts" | grep -nE 'state\.initialized|authenticatedFeaturesInitialized'
git show "$T:packages/cli/src/modules/sso-oidc/oidc.controller.ee.ts" | grep -nE "emit\('user-logged-in'"
git grep -nE 'scopesUseExpressionMapping' "$T" -- packages/cli/src/modules/provisioning.ee/provisioning.service.ee.ts
git grep -nE 'userInfoFromIdTokenClaims' HEAD -- packages/cli/src/modules/sso-oidc   # expect >= 3

# §4 Foundry / APIM
git ls-tree -r "$T" -- packages/@n8n/nodes-langchain/credentials | grep -iE 'azure|entra'
git grep -nE 'approvedModels' HEAD -- packages/@n8n/nodes-langchain/nodes/llms/LmChatAzureOpenAi

# §5 metrics and Docker
git grep -nE 'execution_mode|project_id' "$T" -- packages/cli/src/metrics/prometheus/event-bus-metrics.service.ts
git show "$T:docker/docker-bake.hcl" | grep -nE 'target|isolated-vm|node-gyp'

# §10 migration slot (expect 0 hits upstream)
git ls-tree -r --name-only "$T" -- packages/@n8n/db/src/migrations/common | grep 1796300000001

# §12 must survive every rebase (expect hits on HEAD)
git grep -nE 'canRevealDynamicCredentialsExecution|isSelfManualReveal' HEAD -- packages/cli/src/modules/redaction/executions/execution-redaction.service.ts
git grep -nE 'hookFunctionsStampManualUser' HEAD -- packages/cli/src/execution-lifecycle/execution-lifecycle-hooks.ts

# §13
git grep -nE 'splitPemBlocks' HEAD -- packages/nodes-base/nodes/Webhook/utils.ts

# Dropped fork code that must stay gone (expect 0 hits)
git grep -nE 'canConnectResolvableCredential|workflowHasIdentityProvidingTrigger' HEAD -- packages/frontend/editor-ui/src
git grep -nE "from 'axios'" HEAD -- packages/cli/src/modules/external-secrets.ee packages/cli/src/modules/dynamic-credentials.ee
```

- 0 hits for a fork marker: not adopted, cherry-pick as is.
- Partial hits: keep the fork shape and layer upstream's additions on top.
- Exact upstream behaviour: drop the cherry-pick and record the SHA in the chore message.

## Manual smoke checklist

- [ ] OIDC login (Azure Entra): admin gets `global:admin`, member gets `global:member`.
- [ ] OIDC "Test Connection" succeeds. `BadRequestError: Invalid token` means the userinfo fallback was dropped (§3).
- [ ] `docker logs n8n` shows no `ZodError` at boot and no Akeyless `body` or `data` payloads.
- [ ] Logout then login again: the editor loads and hooks run once (§3).
- [ ] An Akeyless secret resolves in a workflow (§2).
- [ ] `/metrics` shows `n8n_audit_workflow_executed_total` with `execution_mode` and `project_id` (§5).
- [ ] `LmChatAzureOpenAi` works through the APIM path and lists only approved models (§4).
- [ ] `/seed` returns 404 for an unknown credential and for a denied caller, with the same body (§9).
- [ ] OIDC login seeds a Graph credential; a failed exchange creates no user (§10).
- [ ] A resolver miss uses the fallback credential and emits `dynamic-credential-fallback-used` (§11).
- [ ] A manual run shows the user's own dynamic-credential data (§12).
- [ ] A Webhook node with two PEM keys accepts a token signed by either key (§13).

## Troubleshooting: things that have burned us before

| Symptom | Fix |
|---|---|
| `ZodError: scopesUseExpressionMapping: Required` at boot | A legacy DB row lacks the field. The merge-before-parse in `provisioning.service.ee.ts::loadConfigurationFromDatabase` heals it. Keep that code. |
| OIDC admin login leaves the user as member | Look for the `OIDC provisioning:` diagnostic in logs. Check `scopesInstanceRoleClaimName` in the settings row. See the Azure Entra settings in §3. |
| Secrets in `docker logs` | Regression in the `akeyless.ts` log redaction (§2). Restore method, URL and status-only logging. |
| `pnpm install --frozen-lockfile` fails on `patchedDependencies` | An editor truncated `package.json`. Run `git checkout -- package.json` and retry. |
| `build-n8n.mjs` was killed, `package.json` files look stripped | Restore them with the `git checkout` command in step 9. Run that command before each re-pack, because the script appends `'!dist/**/e2e.*'` on every run. |
| Image crash-loops with `Cannot find module` for an HTTP client | The fork must not import `axios` (it fails lint and is not a runtime dependency). Use `OutboundHttp`. |
| Migration order wrong after a merge | The index files are generated. Delete your hunks and run `packages/@n8n/db/scripts/generate-migration-index.mjs`. |
| `no-uncentralized-http` lint error in fork code | Use `OutboundHttp`. Do not add an `eslint-disable`. |
| TS2451 duplicate `eventService` / "Expected 7 arguments" in the OIDC controller | Auto-merge doubled a DI parameter. Remove the duplicate from the constructor and the test. |
| `n8n-local-rules/no-error-instance-in-to-throw` lint error | Split `toThrow(new E('m'))` into `toThrow(E)` and `toThrow('m')` on the same promise. |
| `@n8n/eslint-plugin-community-nodes` lint fails with a missing rule module | Stale turbo cache. Run `rm -rf packages/@n8n/eslint-plugin-community-nodes/{dist,tsconfig*.tsbuildinfo,.turbo}` then rebuild the plugin. |
| Packages fail with `No tests found` | Upstream empty-test packages. Use `--continue`. List them with `node scripts/find-empty-test-packages.mjs`. |
| CLI integration tests fail in the full run but pass alone | Parallel-worker pollution. Run each file with `pnpm test <file> --maxWorkers=1`. |
| `syslog-tls.test.ts` accepts an invalid certificate | `NODE_TLS_REJECT_UNAUTHORIZED=0` is set by a corporate proxy. Run that test with `env -u NODE_TLS_REJECT_UNAUTHORIZED`. |
| Docker build fails at `ln -s ... /usr/local/bin/n8n` | You are building from `master`. Check out the fork branch. |
| macOS pack fails with `ENOTEMPTY` | `rm -rf compiled dist/task-runner-javascript` before `build-n8n.mjs`. |
| `project_id="unknown"` on the first webhook run | Known cold-start gap (§5). Filter it in queries. |
| Dynamic-credential self-reveal stops working while tests stay green | A cherry-pick dropped §12. Run the §12 audit greps and the redaction and lifecycle-hook tests. |

## Ownership

Owned by the platform team. Update this file in the same PR that adds or
changes a customization.

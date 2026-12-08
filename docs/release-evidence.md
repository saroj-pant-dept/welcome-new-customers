# Release evidence: customer-welcome app

Release candidate: `main` @ `18e8a3c` (code identical to `0c1c37a`), app version **1.2.0**.
Status: **held at Stage**. Production has not been deployed and needs an explicit release decision.
Prepared 2026-12-08. Owner: Saroj Pant.

## 1. Blueprint and baseline

- **Blueprint (Lab 9, CDA):**
  - On a Commerce `observer.customer_save_commit_after` for a **new** customer (`created_at == updated_at`), send the customer's email and creation time to the AISense webhook capture service.
  - Record the `capture_id`.
  - The base URL comes from App Management business configuration.
- **Baseline:** tag `cda-baseline` (`5b8cc2d`), the untouched CDA export.
- **Diff baseline → release:** 40 files, +4261 / −602.
  - App code (`src`, `scripts`, `app.commerce.config.ts`): 28 files, +1291 / −47.
  - The rest is the CI workflows, docs and the lockfile (`aio-commerce-lib-app` 2.0.0 → 2.2.0).
  - Review it with `git diff cda-baseline..main`.

## 2. Data inventory

| Data | Source | Stored? | Logged? |
|---|---|---|---|
| Customer email | Event payload | No. Sent to AISense only. | No |
| Customer ID (`id` or `entity_id`) | Event payload | No. Only HMAC(salt, id) as `customer_key`. | No |
| `created_at` | Event payload | As `event_time` (ISO, UTC) | No |
| `attempt_id` = HMAC(salt, `welcome:v1:{id}:{created_at}`) | Derived | Yes (unique index) | First 12 characters only (`ref`) |
| `status`, `capture_id`, `error_category`, `tries`, `completed_at` | Derived | Yes | `status`, `capture_id`, `category` |
| Names, address, raw event, tokens | n/a | Never | Never |

- **Store:** App Builder Database Storage (amer), collection `welcome-delivery-history`. There is **no State** copy; a test enforces this.
- **Admin view:** shows `ref`, status, capture ID, timestamps, error category and tries. No personal data.

## 3. Tests and build

- `npm test`: **44/44**.
- `aio app test`: passes (`node --test` per extension via `hooks.test`).
- `aio app build`: passes. Typecheck covers actions and web-src.
- The tests cover:
  - new vs updated customer
  - missing or invalid event fields
  - `id` / `entity_id`
  - duplicate delivery
  - upstream timeout and rejection
  - deterministic attempt IDs
  - index setup
  - paging limits and cursor
  - no history
  - database failure returning an explicit 503
  - the Admin request checks and the Commerce access check
  - State/Database consistency

## 4. Pipeline and Stage deployment

Every Stage deploy went through PR checks, then a merge to `main`, then the **`stage-deploy`** reviewer, then deploy.

| PR | Merge | Stage run | Result |
|---|---|---|---|
| #1 Hardened CI/CD + lib-app 2.2.0 | `3d0929e` | 47950506514 | Deployed. The post-deploy hook failed: 403 org-mismatch, fixed in #2. |
| #2 IMS org for upgrade hook | `7f3ae9c` | 47952507851 | Success; hook "already up to date" |
| #3 `entity_id` fix, 1.2.0 | `0c1c37a` | 47955595317 | Success; upgrade planned, then run in App Management |
| #4 Rollback rehearsal (revert #3) | `5525229` | 47958320930 | Success |
| #5 Restore (reapply #3) | `18e8a3c` | 47959269478 | Success; hook "already up to date" |

Run URLs are `https://github.com/saroj-pant-dept/welcome-new-customers/actions/runs/<id>`. Each successful run keeps `test-evidence-<sha>` and `stage-deploy-evidence-<sha>` artifacts (30 days).

- **PR boundary (PR #1, run 47949560037):** 0 deploy steps, 0 deployment records, 0 pending reviews, no Production reference. gitleaks: no leaks.
- **Stage endpoints (namespace `457595-practicebuilderbuild-stage`):**
  - `welcome-admin/delivery-history` (web, `require-adobe-auth`). Returns 401 without a token.
  - `customer-welcome/notify-new-customer` (non-web, invoked by I/O Events).
- **App Management:** installed **1.2.0** via a reviewed manual upgrade:
  - 1.0.0 → 1.1.0: Admin UI mass action and the collection setup step.
  - 1.1.0 → 1.2.0: the `entity_id` event field.
  - The live Commerce subscription fields are `id, email, created_at, updated_at, entity_id`.

## 5. Stage smoke test (State and Database Storage)

- **Customer 87** (synthetic, Admin-created):
  - 2 I/O Events deliveries, both 200.
  - **1** history record: `delivered`, capture `078baa25…`, tries 1. The service was called once.
- **After restore:** a new synthetic customer was `delivered`, capture `bb9f7689…`, tries 1.
- **Delivery-history view:** works in Admin (mass action, ACL-protected). Close returns to the grid.
- **Logs (App Builder Logs):** only `operation`, `ref`, `status`, `capture_id`, `errorType`, `category`. No email, name, raw event or token.
- **Forced database failure** (real `aio-lib-db` client, revoked token): **503 `history_unavailable`**, never an empty list.

## 6. Secret scan

- gitleaks (official image, pinned digest) over full history on every PR and every deploy validation: **no leaks**.
- No repository-level secrets. Environment secrets only: `stage` 7, `stage-deploy` 15 plus 2 variables, `production` 0.
- Commit authors use the GitHub noreply address.

## 7. Review report (findings and resolution)

| Finding | Severity | Resolution |
|---|---|---|
| History action returned any customer's history to any org token (IDOR) | High | Server-side check: Commerce `GET /V1/customers/{id}` with the admin's own token, fail closed |
| Real timeouts not retried (`DOMException` code 23) | Medium | Fixed and tested |
| Admin view Close button did nothing | Low | Fixed; web-src now typechecked |
| CDA pinned `aio-commerce-lib-app` 2.0.0, so no App Management upgrades | Medium | Upgraded to 2.2.0 |
| Generated deploy workflow omitted app inputs | High | Inputs passed from environment secrets and variables |
| `npx aio` in CI ran an unrelated npm package | High (supply chain) | Pinned `adobe/aio-cli-setup-action` |
| Admin-created customers have no `id` in the event, so the action failed closed and sent no welcome | High (functional) | Subscribe to and read `entity_id` (1.2.0) |

## 8. Credential owners

See `docs/ci-cd.md`, "Credential register". Owner: Saroj Pant; created 2026-12-08; rotate by 2027-03-08. Revocation steps are documented there. Production credentials are owned by the release owner and not created.

## 9. Rollback evidence

- Previous known-good `7f3ae9c` was redeployed through the same reviewer-gated workflow (PR #4, run 47958320930).
- Delivery history survived the code rollback (customer 87 record intact).
- The current code was restored through the same workflow (PR #5, run 47959269478) and verified with a new delivered customer.
- Code rollback and App Management configuration are separate: the offered "1.1.0" plan was **not** run during the rehearsal.

## 10. Production

- `deploy_prod.yml` runs: **0**. Releases: **0**. `v*` tags: **0**. Production deployment records: **0**. Production secrets: **0**.
- To release:
  1. The release owner populates the `production` environment.
  2. Publish a `v*` release with this file attached as `release-evidence.md`.
  3. Approve the `production` environment review.

## Known gaps / follow-ups

1. Failures are silent apart from Debug Tracing: a sustained 5xx from `notify-new-customer` alerts nobody. Add log forwarding and an alert.
2. `AIO_COMMERCE_CONFIG_ENCRYPTION_KEY` is unset. Fine while there's no secret-type config field.
3. App Builder Logs keep 3 days. Configure log forwarding for audit.
4. A Node `url.parse()` deprecation warning appears in the runtime logs (from a dependency).

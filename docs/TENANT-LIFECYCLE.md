# Tenant data export, deletion and retention (issue #359)

**Status:** the library and its tests (`lib/tenant/lifecycle.ts`, `lib/db/tenant-guard.ts`). No tenant has been exported or deleted anywhere, and no retention policy is decided here: every retention is an explicit argument, and the decisions are listed at the end for the owner.

**Part 2 (request flow):** `GET /api/tenant/lifecycle` (scope inventory, retention exceptions, deletion state), `POST /api/tenant/lifecycle/export` (fresh sign-in, audited `tenant.export`), `POST /api/tenant/lifecycle/delete` (owner, fresh sign-in, typed workspace id, explicit opt-out choice; resumes a failed step), the settings "Your data" panel reporting completion and what was kept, and the operator CLI `scripts/tenant-lifecycle.mts` (`--list`, `--resume`, `--reapply`; dry run by default). No tenant has been exported or deleted on a live deployment yet.

## Scope: what "a tenant's data" is

Every table that `lib/tenant/scope.ts` classifies as tenant-scoped:
- tables with their own `tenant_id` or `user_id`;
- tables reached through a parent chain, for example `lead_sources` → `leads` → `scan_jobs.user_id`;
- the tenant's `users` row.

`test/tenant-isolation-db.test.ts` holds the live schema to that registry on both engines, so a new table cannot ship unclassified, and so cannot be missed by export or deletion. Global tables hold no tenant content: Stripe event ids, rate-limit counters, leases, scheduler run totals, the tombstones themselves.

## Export (`exportTenant`)

The export contains every row the tenant owns, table by table, as JSON, plus their `users` row.
- **Left out:** `sessions` and `oauth_states` (token material).
- **Redacted:** stored credentials (`ciphertext`, `refresh_ct`, the encrypted mailbox app passwords `smtp_password_encrypted` and `imap_password_encrypted`), `password_hash` and `salt`, which are listed in `redacted_columns`.
- **Proved in the tests:** the export of one tenant contains every table seeded for it and nothing of the other tenant.

## Deletion (`deleteTenant`): a resumable state machine

Each step is one transaction and moves the tombstone (`tenant_tombstones`) to the next state.

| state | done in that step |
|---|---|
| `requested` | the tombstone is written; from here **no write can add rows** for the tenant (guard, below) except the deletion flow's own closing audit events (audit_events: `tenant.deletion_requested` / `tenant.deletion_erased` / `tenant.deletion_completed`, written only inside the transaction holding the tenant's `audit_closing_gate` row) |
| `revoked` | credentials and sign-in state deleted: sessions, OAuth identities and states, Gmail tokens, connected mailboxes (`mailbox_connections`), LLM keys, connector secrets |
| `cancelled` | queued work deleted (`work_queue`), and the ids of every parent row (scan jobs, leads, batches, monitors, watches) recorded in `tenant_tombstone_keys` |
| `erased` | every tenant-scoped row deleted, children first, except retained tables; unexpired evidence copies are deleted under the tenant's purge gate |
| `completed` | retained tables and their row counts written to the tombstone |

- A failed step rolls back as a whole and leaves the state at the last completed step. Calling `deleteTenant` again resumes from there with the stored policy.
- Re-running a completed deletion changes nothing.
- `until` stops after a given state, for staged deletion.
- **Retention closure.** A retained table must be able to survive the deletion. Before writing the tombstone or deleting anything, deletion refuses a policy that cannot be honoured as written, and changes nothing. Refused:
  - a parent-scoped table kept without its parent (`lead_sources` without `leads`, `leads` without `scan_jobs`): deleting the parent removes its rows;
  - a table with a foreign key whose `ON DELETE` (`CASCADE`, `SET NULL`, `SET DEFAULT`) fires from a deleted table (`commenter_batches.job_id` → `scan_jobs ON DELETE SET NULL`): it would rewrite the retained rows;
  - anything that depends on a credential table, `users` or `organizations`, which are always deleted.

  The retention is never silently widened. Keeping a parent while its children go is allowed. Retained rows are left byte-identical.
- The tombstone holds the tenant id, who asked, when, the policy and what was retained. It holds no tenant content. A second request for a tenant that already has a tombstone must carry the same policy or none (resume); a different policy is refused, never silently replaced by the first.
- `rate_limits` is global (counters keyed by caller), but a key can embed the tenant id: the erase step deletes every key naming the tenant.
- `plan_interest` (an account's request to be told when paid plans open, GetFoolish/dazl-qa#2) belongs to the account that pressed: `user_id` is its tenant column, so that account's export carries the row and its deletion erases it. The sign-up belongs to the person: a row also records the workspace the refusal happened in (`workspace_id`), but nothing is keyed or deleted by it, so deleting some other workspace never removes a member's own sign-up.

**Recreation guard.** Two triggers on every tenant-scoped table, on `users` and `organizations`, and on `memberships.member_id` (SQLite at startup, each dropped and recreated so a changed guard reaches an existing store; Postgres migration `0039` (renumbered from the branchʼs 0025 after #553 took 0038); both generated by `guardTriggers` in `lib/db/tenant-guard.ts`, the Postgres file being its translation):
- `BEFORE INSERT` refuses a row for a tombstoned tenant, or under one of its deleted parent rows;
- `BEFORE UPDATE OF` the registry's scoping column refuses the same, so a row cannot be moved there either: the tenant column (`tenant_id`, `user_id`) on a directly scoped table, the parent key on a parent-scoped table (`leads.scan_job_id`, `lead_sources.lead_id`, `scan_source_runs.job_id`, `scan_source_stats.job_id`, `scan_run_report.job_id`, `commenter_rows.batch_id`, `csv_rows.batch_id`, `monitor_runs.monitor_id`, `monitor_seen.monitor_id`, `watch_seen.watch_id`), the id of `users` and `organizations`, and `memberships.member_id`. It tests the row's old value too, so a tombstoned tenant's row cannot be moved **out** to another tenant and survive the erase under a new owner; a SET that keeps the same value is allowed (no move), and the chain lookups run only when the key changes.
- **Not guarded: secondary keys on directly scoped tables.** 30 columns named like a parent key sit on tables that are scoped by their own tenant column, and the guard does not cover them: `autopilot_audit.lead_id`, `calcom_bookings.lead_id`, `commenter_batches.job_id`, `company_events.lead_id`, `connector_audit.scan_job_id`, `crm_push_claims.lead_id`, `email_candidates.lead_id`, `email_patterns.lead_id`, `followup_threads.lead_id`, `hiring_feed_crawl.lead_id`, `hiring_feed_crawl.job_id`, `inbound_messages.lead_id`, `lead_enrichments.lead_id`, `lead_evidence_copies.job_id`, `lead_qualifications.lead_id`, `outreach_messages.lead_id`, `outreach_signal_context.lead_id`, `outreach_signal_context.scan_job_id`, `play_research_sources.job_id`, `reopen_messages.lead_id`, `scan_jobs.watch_id`, `scan_jobs.batch_id`, `scan_model_calls.job_id`, `sequences.lead_id`, `source_reviews.job_id`, `source_reviews.lead_id`, `trial_reservations.job_id`, `trial_scans.job_id`, `warm_user_paths.lead_id`, `work_email_lookups.lead_id` (only `commenter_batches.job_id` and `scan_model_calls.job_id` have a foreign key; `batch_id` and `job_id` do not name one table). Such a row stays owned by its own tenant, so export and deletion are unaffected; what it can do is point another tenant's row at a retained parent of the deleted tenant, a cross-tenant reference the routes' tenant checks handle, not the guard. Guarding them would need the registry to know each column's referenced table; not done in this part.

**The invariant: ownership and parent keys can never be moved under a tombstoned tenant or a deleted parent.** A scan still running when the deletion starts, a late scheduler tick, a stale request or an ownership reassignment therefore cannot bring erased data back or put another tenant's row under the deleted one. It holds from the moment the tombstone is written (`requested`), through every staged state, after completion, and on retained tables: nothing new is added or moved in for a deleted tenant. A parent key is refused when the parent row was deleted (`tenant_tombstone_keys`), and also while the parent still exists but its own chain belongs to a tombstoned tenant (a deletion in progress, or a retained parent), so the window before `cancelled` records the keys is covered too.

**In-flight writers (Postgres).** A write for the tenant that passed the guard before the tombstone committed can still be open when a step runs; READ COMMITTED waits for nothing, so the step would delete around it and the write would land afterwards. Every guard trigger therefore holds a shared transaction-scoped advisory lock on the row's tenant id (`pg_advisory_xact_lock_shared(hashtext(<tenant id>))`, resolved through the parent chain for parent-scoped tables; a no-op on SQLite), and each deletion step takes that key exclusively first. The step waits for that tenant's open writers only, never for another tenant's, and no other tenant's writes wait on it. The wait is bounded by `lock_timeout` for the step's transaction (`lockTimeoutMs`, default 5 s): on timeout the step rolls back, the state is unchanged and the error says to retry. SQLite has one writer at a time, so an open writer makes a step fail with `SQLITE_BUSY` rather than lose a row.

The shared-workspace check (decision 9) runs with the tombstone, then again inside the first step (before anything is revoked) and inside the erase step. App writes are READ COMMITTED, so a membership that straddles the tombstone is not refused by isolation: the step waits for it (its guard shares the tenant's advisory lock) and the re-check then finds it, so the deletion stops at `requested` with nothing revoked, or at `cancelled` if the membership arrived after the first step, for the operator to resolve and resume. The policy and retention checks read only the schema, so they run before the tombstone.

Allowed, by design: updates to other columns (a retained suppression's reason, a workspace's name), an update that keeps the same owner or parent, and a move between two parents of the same tenant. Only the tenant, parent-key and account columns are guarded; `tenant_tombstones` and `tenant_tombstone_keys` are the lifecycle's own records and are not guarded. `memberships.member_id` names an account without a foreign key: its guard refuses a tombstoned account joining another workspace, or a membership being moved onto it, from the moment the tombstone is written; the erase step re-runs the shared-workspace check (decision 9) with the rows as they are then, so a store that lacks the guard still stops before erasing. `sessions.active_tenant_id` is not guarded: sessions are a credential table, deleted in the first step, and the guard on `sessions.user_id` refuses new ones.

**Restored backups.**
- A restore brings back rows deleted after the backup and loses tombstones written since.
- `tombstoneLedgerEntry` is one JSON line per deletion (tenant id, time, who, policy; no data). It is kept **off the database**, next to the backup manifests (`docs/RECOVERY.md`).
- **Written by the request flow** (`lib/tenant/ledger.ts`). The file is `DAZL_TOMBSTONE_LEDGER`: outside the database and its backup directory, to be kept off-host with the backups (`ops/backup/offhost-copy.sh` ships an encrypted copy after every backup copy, and `backup-check.mts` alerts when the newest ledger copy is missing, damaged or older than the newest backup copy). The delete route (and `scripts/tenant-lifecycle.mts --resume`) writes the line right after the tombstone commits (state `requested`) and before any data step, fsynced, once per tenant (a resume finds it and appends nothing). If the line cannot be written, the deletion stops at `requested` (nothing erased; new writes for the tenant already refused) and the next request retries. **Unset = account deletion is refused** (503, nothing written): a deletion a restore could silently undo is not offered. Setting it is a deploy step (`web/docs/DEPLOY.md`); until it is set on the host, self-service deletion is off there.
- **Re-applied by the operator** after a restore: `scripts/tenant-lifecycle.mts --reapply --ledger <file> --execute`, step 6 of the recovery plan in `docs/RECOVERY.md`. Proved on a synthetic store in `test/helpers/tenant-lifecycle-routes-runtime.mts`: a pre-deletion copy restored, the route-written ledger re-applied, the tenant gone again, the other tenant unchanged.
- `reapplyTombstones` runs every ledgered deletion on a restored store, each with its original policy and request time. Run it **before the restored store serves traffic**: it is the recovery plan's step 6, after the drill and before sending is re-enabled. A line the restored store now refuses (a tenant that became a shared workspace since the backup, a malformed line) does not stop the later lines: every line is attempted, then the refused ones are thrown together as `TombstoneReapplyError` (which tenants, why, and what was re-applied). The store must not serve until each refused tenant is resolved by the operator.

**Outside the database (operator steps, not automated):**
- revoking the Gmail grant at Google;
- deleting or retaining the customer at Stripe;
- the encrypted off-host backup copies, which expire with backup retention.

## Proved in `test/tenant-lifecycle.test.ts` (synthetic, SQLite) and `test/tenant-lifecycle-guard.test.ts` (both engines)

The fixture is two tenants with a marked row in **every** tenant-scoped table (81 tables each, the registry's count; `test/helpers/tenant-fixture.ts` on either engine, which fails on any table it cannot fill).
- **Export:** complete for the target; nothing of the other tenant; no secret.
- **Deletion:**
  - every table is empty for the target, checked by ownership and by scanning every table for the target's marker, so orphans are caught;
  - the other tenant's snapshot is byte-identical before and after;
  - deletion refuses to run without a decision on opt-outs, refuses to retain a credential table, and refuses an unknown table.
- **No recreation:** an in-flight scan finishing after deletion adds no lead. Inserts for the tenant, under its deleted scan, a new suppression, or the same user id are all refused. The other tenant can still write.
- **No move either** (`test/tenant-lifecycle-guard.test.ts`, SQLite and Postgres, every case with the other tenant byte-identical afterwards):
  - the review's reproduction: after a completed deletion, `UPDATE tenant_memory SET tenant_id = A WHERE tenant_id = B` is refused and no row exists for A;
  - every guarded table swept from the registry: the tenant column of each directly scoped table, the parent key of each parent-scoped table onto A's deleted parent, and `users.id` and `organizations.id`, each refused;
  - a retained parent chain (`scan_jobs`, `leads`, `lead_sources` kept): a lead moved to A's kept scan and a source to A's kept lead are refused, as is re-owning a retained table's row; a retained row's other columns stay editable;
  - a staged deletion stopped at `requested`, `revoked` and `cancelled`: moves under A and under A's still-existing scan, lead and batch are refused at every stage, the deletion resumes to `completed`, and they are refused again;
  - allowed: B's other-column updates, same-owner and same-parent updates, and a move between two of B's own scans;
  - the guard count on each engine equals the generator's: two per guarded table plus `users`, `organizations` and `memberships.member_id` (174 on current main, 87 of them `BEFORE UPDATE OF`; 455's branch had 166/83 before main's autopilot_work, seller_decisions, connector_claims and autopilot_launch_policy tables);
  - decision 9 during a held deletion: the account cannot join another workspace or have a membership moved onto it; with that guard dropped, the first step finds the membership and stops at `requested` with credentials, account and data intact (or the erase step stops at `cancelled` if it arrived later), and the deletion completes once it is removed;
  - in-flight writers (Postgres, `test/tenant-lifecycle-race.test.ts`): a writer open since before the tombstone is waited for and its row erased; another tenant's open write neither delays the deletion nor is blocked by it; a step gives up after `lockTimeoutMs` with the state unchanged and resumes once the writer is gone.
- **Retryable:** staged to `revoked` (credentials gone, data still there), a failure injected into the erase step rolls the step back (state stays `cancelled`), and the resume completes.
- **Restored backup:** a backup taken before deletion is restored, the deletion is re-applied from the ledger line, the target's data is gone again, and the other tenant is untouched.
- **Mutations** (each made in the real module, then reverted):

  | mutation | result |
  |---|---|
  | guard triggers removed | 2 tests fail |
  | UPDATE guards not created | 5 tests fail (review negative, sweep, retained chain, staged deletion, guard count) |
  | live parent chain dropped from the parent-key guard (deleted keys only) | 1 test fails (staged deletion: a move under a not-yet-erased parent) |
  | parent keys not recorded | 1 test fails |
  | a directly scoped table skipped in the erase | 4 tests fail |
  | a parent-scoped table skipped | correctly harmless: every parent-scoped table cascades from its parent |

## Policy decisions for the owner (none decided here)

1. **Opt-outs on deletion.** Keep the tenant's suppression list (`retain`), so the addresses are never mailed again if the account is restored or recreated, or erase it with everything else? If kept, keep the plain address or only a hash, and for how long? The tests run both. `deleteTenant` refuses until one is chosen.
2. **Billing and tax records** (`tenant_plans`, `stripe_ended_subscriptions`, `trial_reservations`): keep for accounting, and for how long, or erase? Stripe itself keeps its own records. Deleting the Stripe customer is a separate decision.
3. **Evidence purge audit** (`evidence_purge_audit`): append-only by design and always kept, as it holds who, why and counts with no tenant content. Confirm.
4. **Consent records** (`consent_ledger`, `mail_read_consent`, `advanced_consent`): erase with the tenant, or keep as proof of consent for a period?
5. **Grace period.** Erase immediately on request, or hold for N days (with sign-in disabled) before the `erased` step? `until: 'revoked'` already supports the hold.
6. **Backups.** How long a deleted tenant's data may remain in backups. This equals the backup retention in docs/RECOVERY.md, and the tombstone ledger must be kept at least that long.
7. **Who may delete.** Tenant self-service, operator only, or both with confirmation. Also how the export is delivered and how long the download link lives.
8. **Remote revocation.** Whether the deletion must also revoke the Gmail grant at Google and delete the Stripe customer automatically. Both are network calls outside this library.
9. **Shared workspaces** (workspaces, #353). A tenant is a workspace, and a personal workspace's id is its founder's account. Deletion today removes the workspace, its memberships and the founder's account, and **refuses** three cases: a team workspace, a workspace with other members, and a founder who also belongs to another workspace. Decide what deleting those means: remove the workspace but keep the person, delete the person everywhere, or move the profile off the account first.

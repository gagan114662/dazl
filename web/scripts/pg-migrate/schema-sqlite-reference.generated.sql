CREATE TABLE adv_budget_lock (tenant_id TEXT NOT NULL, connector TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, connector));

CREATE TABLE adv_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, connector TEXT NOT NULL, at INTEGER NOT NULL, consumer TEXT NOT NULL);

CREATE TABLE advanced_consent (
    tenant_id TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL,
    accepted_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (tenant_id, scope)
  );

CREATE TABLE apollo_credit_ledger (
  tenant_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  scan_id TEXT NOT NULL,
  credit INTEGER NOT NULL DEFAULT 1,
  result TEXT NOT NULL DEFAULT 'reserved',
  PRIMARY KEY (tenant_id, lead_id)
);

CREATE TABLE apollo_credit_total (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  used INTEGER CHECK (used >= 0)
);

CREATE TABLE app_leases (
      name TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    , generation INTEGER NOT NULL DEFAULT 0);

CREATE TABLE audit_closing_gate (tenant TEXT PRIMARY KEY);

CREATE TABLE audit_events (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    actor_id TEXT NOT NULL CHECK (length(actor_id) <= 80),
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'service', 'support')),
    action TEXT NOT NULL CHECK (length(action) <= 64),
    resource_type TEXT NOT NULL CHECK (length(resource_type) <= 40),
    resource_id TEXT CHECK (resource_id IS NULL OR length(resource_id) <= 80),
    decision TEXT NOT NULL CHECK (decision IN ('allowed', 'denied')),
    summary TEXT NOT NULL DEFAULT '{}' CHECK (length(summary) <= 2000),
    correlation_id TEXT CHECK (correlation_id IS NULL OR length(correlation_id) <= 80),
    at INTEGER NOT NULL,
    seq INTEGER NOT NULL
  );

CREATE TABLE audit_purge_gate (id INTEGER PRIMARY KEY CHECK (id = 1));

CREATE TABLE autopilot_audit (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT,
      message_id TEXT,
      action TEXT NOT NULL,
      detail TEXT CHECK (detail IS NULL OR length(detail) <= 200),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE autopilot_launch_policy (
    tenant_id TEXT PRIMARY KEY,
    acceptance_id TEXT NOT NULL CHECK (length(acceptance_id) = 16),
    version TEXT NOT NULL CHECK (length(version) <= 20),
    policy TEXT NOT NULL CHECK (length(policy) <= 8000),
    accepted_at INTEGER NOT NULL,
    launched_at INTEGER,
    preflight TEXT CHECK (preflight IS NULL OR length(preflight) <= 4000)
  );

CREATE TABLE autopilot_settings (
      tenant_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      pause_reason TEXT CHECK (pause_reason IS NULL OR length(pause_reason) <= 100),
      consent_version TEXT,
      consent_at INTEGER,
      daily_cap INTEGER NOT NULL DEFAULT 20 CHECK (daily_cap BETWEEN 1 AND 50)
    , followups_enabled INTEGER NOT NULL DEFAULT 0);

CREATE TABLE autopilot_work (
      message_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (length(reason) <= 40),
      next_at INTEGER,
      authority TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      claimed_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE bounce_records (
      tenant_id TEXT NOT NULL, outreach_message_id TEXT NOT NULL, recipient TEXT NOT NULL,
      status TEXT NOT NULL, source TEXT NOT NULL, source_gmail_id TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, outreach_message_id, recipient)
    );

CREATE TABLE calcom_bookings (
      tenant_id      TEXT NOT NULL,
      booking_uid    TEXT NOT NULL,
      attendee_email TEXT NOT NULL,
      attendee_name  TEXT,
      lead_id        TEXT,
      created_at     INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'ended', 'held', 'no_show', 'cancelled', 'rescheduled')), start_at INTEGER, end_at INTEGER, ical_uid TEXT, ical_seq INTEGER, detail_ms INTEGER, attendees TEXT, cancelled_ms INTEGER, rescheduled_to TEXT, rescheduled_from TEXT, ended_at INTEGER, no_show_marks TEXT, manual_outcome TEXT CHECK (manual_outcome IS NULL OR manual_outcome IN ('held', 'no_show', 'cancelled')), manual_at INTEGER, manual_by TEXT, last_event_ms INTEGER, lead_prev_stage TEXT,
      PRIMARY KEY (tenant_id, booking_uid)
    );

CREATE TABLE calcom_hooks (
      tenant_id  TEXT PRIMARY KEY,
      secret     TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE commenter_batches (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      context    TEXT NOT NULL CHECK (length(context) BETWEEN 1 AND 500),
      total      INTEGER NOT NULL,
      job_id     TEXT REFERENCES scan_jobs(id) ON DELETE SET NULL,
      note       TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE commenter_rows (
      id          TEXT PRIMARY KEY,
      batch_id    TEXT NOT NULL REFERENCES commenter_batches(id) ON DELETE CASCADE,
      profile_url TEXT NOT NULL CHECK (length(profile_url) BETWEEN 1 AND 500),
      slug        TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 100),
      name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
      name_source TEXT NOT NULL CHECK (name_source IN ('csv','derived')),
      title       TEXT CHECK (title IS NULL OR length(title) <= 150),
      company     TEXT CHECK (company IS NULL OR length(company) <= 150),
      lead_id     TEXT REFERENCES leads(id) ON DELETE SET NULL,
      note        TEXT
    , insert_seq INTEGER);

CREATE TABLE company_deals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    amount TEXT NOT NULL,
    currency TEXT NOT NULL,
    stage TEXT NOT NULL,
    expected_close TEXT NOT NULL,
    stage_history TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  );

CREATE TABLE company_events (
      id                 TEXT PRIMARY KEY,
      tenant_id          TEXT NOT NULL,
      company_key        TEXT NOT NULL CHECK (length(company_key) <= 254),
      company_name       TEXT CHECK (company_name IS NULL OR length(company_name) <= 200),
      scope              TEXT NOT NULL CHECK (scope IN ('account','market')),
      lead_id            TEXT,
      event_type         TEXT NOT NULL,
      summary            TEXT NOT NULL CHECK (length(summary) <= 300),
      detail             TEXT,
      source_url         TEXT NOT NULL CHECK (length(source_url) <= 500 AND source_url LIKE 'http%'),
      source_published_at TEXT CHECK (source_published_at IS NULL OR length(source_published_at) = 10),
      retrieved_at       INTEGER NOT NULL,
      first_seen_at      INTEGER NOT NULL,
      last_seen_at       INTEGER NOT NULL,
      confidence         INTEGER,
      UNIQUE (tenant_id, company_key, event_type, source_url)
    );

CREATE TABLE company_first_published_email_display (
   tenant_id TEXT NOT NULL,
   lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
   scan_job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
   attempt INTEGER NOT NULL CHECK (attempt >= 0),
   version INTEGER NOT NULL CHECK (version = 1),
   domain TEXT NOT NULL CHECK (length(domain) <= 253),
   person TEXT NOT NULL CHECK (length(person) <= 120),
   address TEXT NOT NULL CHECK (length(address) <= 254),
   source_url TEXT NOT NULL CHECK (length(source_url) <= 500),
   role_quote TEXT NOT NULL CHECK (length(role_quote) <= 60),
   observed_at INTEGER NOT NULL CHECK (observed_at > 0),
   PRIMARY KEY (tenant_id, lead_id)
 );

CREATE TABLE company_renewals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    renewal_date TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  );

CREATE TABLE connector_audit (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      connector  TEXT NOT NULL,
      scan_job_id TEXT,
      lookup     TEXT NOT NULL CHECK (length(lookup) <= 200),
      status     TEXT NOT NULL,
      results    INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , insert_seq INTEGER);

CREATE TABLE connector_claims (
      tenant_id   TEXT NOT NULL,
      connector   TEXT NOT NULL,
      scan_job_id TEXT NOT NULL,
      lookup      TEXT NOT NULL CHECK (length(lookup) <= 200),
      status      TEXT NOT NULL CHECK (status IN ('reserved','ok','empty','rejected')),
      claimed_at  INTEGER NOT NULL,
      settled_at  INTEGER,
      memo        TEXT,
      PRIMARY KEY (tenant_id, connector, scan_job_id, lookup)
    );

CREATE TABLE consent_ledger (
      id           TEXT PRIMARY KEY,
      tenant_id    TEXT NOT NULL,
      contact      TEXT NOT NULL,
      channel      TEXT NOT NULL CHECK (channel IN ('email','phone')),
      scope        TEXT NOT NULL CHECK (length(scope) <= 40),
      basis        TEXT NOT NULL CHECK (length(basis) <= 40),
      evidence_ref TEXT NOT NULL CHECK (length(evidence_ref) <= 200),
      granted_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      revoked_at   INTEGER,
      revoke_reason TEXT CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 60)
    );

CREATE TABLE crawl_pages (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      scan_job_id TEXT NOT NULL,
      site        TEXT NOT NULL,
      url         TEXT NOT NULL CHECK (length(url) <= 500 AND url LIKE 'http%'),
      status      INTEGER NOT NULL,
      fetched_at  INTEGER NOT NULL,
      UNIQUE (tenant_id, scan_job_id, site, url)
    );

CREATE TABLE crm_push_claims (
      tenant_id   TEXT NOT NULL,
      destination TEXT NOT NULL,
      lead_id     TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'failed', 'uncertain', 'resolved_created', 'resolved_not_created')),
      external_id TEXT,
      attempt_id  TEXT NOT NULL,
      claimed_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL, result TEXT, reason TEXT, created_id TEXT, account_id TEXT, evidence_state TEXT,
      PRIMARY KEY (tenant_id, destination, lead_id)
    );

CREATE TABLE csv_batches (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      total      INTEGER NOT NULL,
      note       TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , run_budget TEXT CHECK (run_budget IS NULL OR length(run_budget) <= 200), budget_recorded INTEGER NOT NULL DEFAULT 0);

CREATE TABLE csv_rows (
      id       TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES csv_batches(id) ON DELETE CASCADE,
      domain   TEXT NOT NULL CHECK (length(domain) BETWEEN 1 AND 253),
      state    TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','skipped')),
      note     TEXT,
      job_id   TEXT REFERENCES scan_jobs(id) ON DELETE SET NULL
    );

CREATE TABLE email_candidates (
      tenant_id TEXT NOT NULL, lead_id TEXT NOT NULL, person TEXT NOT NULL CHECK (length(person) <= 120),
      address TEXT NOT NULL CHECK (length(address) <= 254), format TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified')),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), verification TEXT NOT NULL DEFAULT 'none' CHECK (verification IN ('none','pending','verified','catch_all','undeliverable','uncertain','refused')), verifier TEXT CHECK (verifier IS NULL OR length(verifier) <= 40), checked_at INTEGER, country_basis TEXT CHECK (country_basis IS NULL OR length(country_basis) <= 160), tier TEXT NOT NULL DEFAULT 'guessed' CHECK (tier IN ('published','guessed')), source_url TEXT CHECK (source_url IS NULL OR length(source_url) <= 500), confidence TEXT CHECK (confidence IS NULL OR confidence IN ('high','medium','low')), PRIMARY KEY (lead_id, address));

CREATE TABLE email_patterns (
      tenant_id TEXT NOT NULL, lead_id TEXT NOT NULL, site TEXT NOT NULL, format TEXT NOT NULL, support INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), confidence TEXT CHECK (confidence IS NULL OR confidence IN ('high','medium','low')), score INTEGER CHECK (score IS NULL OR (score >= 0 AND score <= 100)), runner_up INTEGER, evidence TEXT CHECK (evidence IS NULL OR length(evidence) <= 2000), PRIMARY KEY (lead_id, site));

CREATE TABLE email_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset', 'change')),
    email TEXT NOT NULL CHECK (length(email) <= 254),
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  , delivery_state TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, delivery_due_at INTEGER);

CREATE TABLE email_verify_usage (
      verifier TEXT NOT NULL CHECK (length(verifier) <= 40), month TEXT NOT NULL CHECK (length(month) = 7),
      n INTEGER NOT NULL DEFAULT 0 CHECK (n >= 0), PRIMARY KEY (verifier, month));

CREATE TABLE evidence_purge_audit (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  operator TEXT NOT NULL CHECK (length(operator) BETWEEN 2 AND 120),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
  copies_deleted INTEGER NOT NULL,
  bytes_deleted INTEGER NOT NULL,
  leads_unlinked INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);

CREATE TABLE evidence_purge_gate (tenant_id TEXT PRIMARY KEY);

CREATE TABLE first_party_config_meta (
    tenant_id      TEXT PRIMARY KEY,
    retention_days INTEGER NOT NULL,
    recorded_at    INTEGER NOT NULL,
    last_purge_at  INTEGER
  );

CREATE TABLE first_party_withdrawals (
    tenant_id    TEXT NOT NULL,
    person_key   TEXT NOT NULL,
    withdrawn_at INTEGER NOT NULL,
    recorded_at  INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, person_key)
  );

CREATE TABLE followup_messages (
      tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL, step INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('sending','sent','uncertain')),
      gmail_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, thread_id, step)
    );

CREATE TABLE followup_threads (
      tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL, lead_id TEXT NOT NULL, to_email TEXT NOT NULL, root_message_id TEXT NOT NULL,
      last_activity_at INTEGER NOT NULL, last_lead_reply_at INTEGER, followups_sent INTEGER NOT NULL DEFAULT 0, last_followup_at INTEGER,
      stopped TEXT CHECK (stopped IS NULL OR length(stopped) <= 40),
      PRIMARY KEY (tenant_id, thread_id)
    );

CREATE TABLE gmail_accounts (
      tenant_id    TEXT PRIMARY KEY,
      email        TEXT NOT NULL,
      refresh_ct   TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','needs_reconnect')),
      connected_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , read_granted INTEGER NOT NULL DEFAULT 0);

CREATE TABLE hiring_feed_crawl (
    lead_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, company_key TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, claim TEXT
  );

CREATE TABLE inbound_messages (
      gmail_id TEXT NOT NULL, tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL, lead_id TEXT, from_email TEXT NOT NULL,
      excerpt TEXT NOT NULL CHECK (length(excerpt) <= 200), classification TEXT NOT NULL, received_at INTEGER NOT NULL, outreach_message_id TEXT, inbox_read_at INTEGER, message_key TEXT,
      PRIMARY KEY (tenant_id, gmail_id)
    );

CREATE TABLE inbox_thread_claims (
    tenant_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    PRIMARY KEY (tenant_id, thread_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES memberships (tenant_id, member_id) ON DELETE CASCADE
  );

CREATE TABLE inbox_thread_reads (tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL, read_upto INTEGER NOT NULL, PRIMARY KEY (tenant_id, thread_id));

CREATE TABLE invitations (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    email TEXT NOT NULL CHECK (length(email) <= 254),
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'operator', 'viewer')),
    token_hash TEXT NOT NULL UNIQUE,
    invited_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    accepted_at INTEGER,
    accepted_by TEXT,
    revoked_at INTEGER
  );

CREATE TABLE lead_enrichments (
      id          TEXT PRIMARY KEY,
      lead_id     TEXT NOT NULL,
      tenant_id   TEXT NOT NULL,
      connector   TEXT NOT NULL,
      kind        TEXT NOT NULL,
      value       TEXT NOT NULL CHECK (length(value) <= 254),
      label       TEXT CHECK (label IS NULL OR length(label) <= 200),
      confidence  INTEGER,
      source_url  TEXT NOT NULL CHECK (length(source_url) <= 500 AND source_url LIKE 'http%'),
      source_date TEXT NOT NULL CHECK (length(source_date) = 10),
      retrieved_at INTEGER NOT NULL, insert_seq INTEGER, inquiry_company_domain TEXT,
      UNIQUE (lead_id, connector, kind, value)
    );

CREATE TABLE lead_evidence_copies (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '' CHECK (length(CAST(title AS BLOB)) <= 1024),
  title_sha256 TEXT NOT NULL CHECK (length(title_sha256) = 64),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  text TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length <= 262144),
  fetched_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  expires_at INTEGER NOT NULL,
  UNIQUE (tenant_id, job_id, attempt, canonical_url)
);

CREATE TABLE lead_feedback (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('accept', 'reject')),
    level TEXT NOT NULL CHECK (level IN ('account', 'person', 'event')),
    reason TEXT CHECK (reason IS NULL OR reason IN ('wrong_industry', 'wrong_location', 'competitor', 'existing_relationship', 'not_useful', 'wrong_person', 'wrong_timing')),
    company_key TEXT NOT NULL,
    domain TEXT,
    person_name TEXT,
    person_contact TEXT,
    event_date TEXT,
    source_host TEXT,
    signal_kind TEXT,
    lead_id TEXT,
    job_id TEXT,
    actor_id TEXT,
    note TEXT CHECK (note IS NULL OR length(note) <= 300),
    created_at INTEGER NOT NULL,
    reset_at INTEGER,
    reset_reason TEXT CHECK (reset_reason IS NULL OR length(reset_reason) <= 200)
  );

CREATE TABLE lead_need_evidence (
      tenant_id         TEXT NOT NULL,
      job_id            TEXT NOT NULL,
      lead_id           TEXT NOT NULL,
      basis             TEXT NOT NULL CHECK (basis IN ('demand_post', 'hiring_trigger', 'none')),
      verdict           TEXT NOT NULL CHECK (verdict IN ('verified_buying_need', 'needs_evidence', 'trigger_only', 'excluded', 'unqualifiable', 'unproven')),
      reason            TEXT CHECK (reason IS NULL OR length(reason) <= 200),
      qualifier_version TEXT,
      offer             TEXT,
      window_days       INTEGER,
      rubric_reason     TEXT CHECK (rubric_reason IS NULL OR length(rubric_reason) <= 60),
      demand_class      TEXT,
      demand_tier       TEXT,
      scores            TEXT,
      families          TEXT,
      reasons           TEXT,
      missing           TEXT,
      requester         TEXT,
      mentioned_orgs    TEXT,
      source_url        TEXT,
      source_title      TEXT,
      source_text       TEXT,
      author_name       TEXT,
      author_headline   TEXT,
      author_company    TEXT,
      author_url        TEXT,
      published_at      TEXT,
      lead_digest       TEXT,
      plan_support      TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, lead_id)
    );

CREATE TABLE lead_qualifications (
    tenant_id TEXT NOT NULL, lead_id TEXT NOT NULL, prompt_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running','done','failed')),
    vendor TEXT, model TEXT, served_model TEXT, result TEXT, usage TEXT, error TEXT, evidence TEXT,
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE (tenant_id, lead_id, prompt_sha256));

CREATE TABLE lead_sources (
      lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      collector TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      PRIMARY KEY (lead_id, collector, attempt)
    );

CREATE TABLE leads (
      id          TEXT PRIMARY KEY,
      scan_job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
      name        TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 150),
      company     TEXT NOT NULL DEFAULT '' CHECK (length(company) <= 150),
      contact     TEXT CHECK (contact IS NULL OR length(contact) <= 254),
      signal      TEXT NOT NULL CHECK (length(signal) BETWEEN 1 AND 500),
      source_url  TEXT NOT NULL CHECK (length(source_url) <= 500 AND (source_url LIKE 'https://%' OR source_url LIKE 'http://%')),
      score       INTEGER NOT NULL DEFAULT 50 CHECK (score BETWEEN 0 AND 100),
      created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), stage TEXT, watch_new INTEGER NOT NULL DEFAULT 0, evidence_excerpt TEXT CHECK (evidence_excerpt IS NULL OR length(evidence_excerpt) <= 400), icp_match TEXT CHECK (icp_match IS NULL OR length(icp_match) <= 400), event_date TEXT, date_status TEXT CHECK (date_status IS NULL OR date_status IN ('verified','unverified','undated')), retrieved_at INTEGER, confidence INTEGER CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 100), dedup_key TEXT, review_reason TEXT, evidence_origin TEXT CHECK (evidence_origin IS NULL OR evidence_origin IN ('tinyfish_copy')), own_fetch_failure TEXT, evidence_copy_sha256 TEXT, evidence_purged_at INTEGER, timing_note TEXT CHECK (timing_note IS NULL OR length(timing_note) <= 300), published_at TEXT, evidence_copy_id TEXT, human_confirmed_at INTEGER, human_confirmed_from TEXT, company_domain TEXT CHECK (company_domain IS NULL OR length(company_domain) <= 253), quarantined_at INTEGER, quarantine_reason TEXT CHECK (quarantine_reason IS NULL OR length(quarantine_reason) <= 300), fit INTEGER CHECK (fit IS NULL OR fit BETWEEN 0 AND 5), intent INTEGER CHECK (intent IS NULL OR intent BETWEEN 0 AND 5), action INTEGER CHECK (action IS NULL OR action BETWEEN 0 AND 5), why TEXT CHECK (why IS NULL OR length(why) <= 600), signals TEXT CHECK (signals IS NULL OR length(signals) <= 1000), seen_before INTEGER NOT NULL DEFAULT 0, signal_kind TEXT, source_kind TEXT, event_date_proof TEXT CHECK (event_date_proof IS NULL OR event_date_proof IN ('page_bound','ats_structured','page_structured')), event_date_proof_note TEXT CHECK (event_date_proof_note IS NULL OR length(event_date_proof_note) <= 200), insert_seq INTEGER,
      CHECK (name <> '' OR company <> '')
    );

CREATE TABLE li_ext_tokens (tenant_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);

CREATE TABLE li_results (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, source_url TEXT NOT NULL, fetched_at INTEGER NOT NULL, payload TEXT NOT NULL);

CREATE TABLE li_task_gate (tenant_id TEXT PRIMARY KEY, tz TEXT, next_allowed_at INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
      open_min INTEGER NOT NULL DEFAULT 540, close_min INTEGER NOT NULL DEFAULT 1020, override_close_min INTEGER, override_until INTEGER);

CREATE TABLE li_tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL,
      requested_by TEXT, attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, created_at INTEGER NOT NULL, served_at INTEGER, done_at INTEGER, outcome TEXT);

CREATE TABLE lifecycle_events (
      event_key      TEXT PRIMARY KEY,
      kind           TEXT NOT NULL CHECK (kind IN ('signup','activation','payment')),
      email          TEXT NOT NULL,
      account_tenant TEXT,
      created_at     INTEGER NOT NULL,
      activated_at   INTEGER
    );

CREATE TABLE mail_bounce_scan_consent (tenant_id TEXT PRIMARY KEY, version TEXT NOT NULL, accepted_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)));

CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT NOT NULL, accepted_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)));

CREATE TABLE mailbox_connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('smtp', 'gmail', 'outlook')),
      smtp_host TEXT, smtp_port INTEGER, smtp_username TEXT, smtp_password_encrypted TEXT,
      imap_host TEXT, imap_port INTEGER, imap_username TEXT, imap_password_encrypted TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, imap_uidvalidity INTEGER, imap_last_uid INTEGER, imap_state_at INTEGER, imap_read_at INTEGER, imap_state TEXT, imap_attempt INTEGER,
      UNIQUE (tenant_id, provider)
    );

CREATE TABLE memberships (
    tenant_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'operator', 'viewer')),
    created_at INTEGER NOT NULL,
    added_by TEXT,
    PRIMARY KEY (tenant_id, member_id)
  );

CREATE TABLE monitor_alerts (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      run_id     TEXT NOT NULL,
      event_key  TEXT NOT NULL,
      kind       TEXT NOT NULL CHECK (kind IN ('new_company','new_signal','now_reachable')),
      company    TEXT NOT NULL,
      latency_s  INTEGER NOT NULL,
      at         INTEGER NOT NULL
    );

CREATE TABLE monitor_cursors (
      monitor_id      TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      source          TEXT NOT NULL,
      last_event_at   INTEGER,
      last_checked_at INTEGER NOT NULL,
      PRIMARY KEY (monitor_id, source)
    );

CREATE TABLE monitor_events (
      user_id         TEXT NOT NULL,
      event_key       TEXT NOT NULL,
      entity_key      TEXT NOT NULL,
      monitor_id      TEXT NOT NULL,
      occurred_at     INTEGER NOT NULL,
      first_seen_at   INTEGER NOT NULL,
      last_checked_at INTEGER NOT NULL,
      actionable_at   INTEGER,
      reachable_at    INTEGER,
      PRIMARY KEY (user_id, event_key)
    );

CREATE TABLE monitor_runs (
      id         TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      job_id     TEXT NOT NULL,
      ran_at     INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      processed  INTEGER NOT NULL DEFAULT 0,
      new_count  INTEGER
    , missed_runs INTEGER NOT NULL DEFAULT 0);

CREATE TABLE monitor_seen (
      monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      dedup_key  TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (monitor_id, dedup_key)
    );

CREATE TABLE monitors (
      id             TEXT PRIMARY KEY,
      user_id        TEXT NOT NULL,
      query          TEXT NOT NULL CHECK (length(query) BETWEEN 3 AND 600),
      icp            TEXT,
      sources        TEXT,
      interval_hours INTEGER NOT NULL,
      enabled        INTEGER NOT NULL DEFAULT 1,
      paused_reason  TEXT,
      last_run_at    INTEGER,
      next_run_at    INTEGER,
      created_at     INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , alert_policy TEXT NOT NULL DEFAULT 'all' CHECK (alert_policy IN ('all','reachable','new_companies')));

CREATE TABLE newsjacks (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      url        TEXT NOT NULL CHECK (length(url) <= 500),
      title      TEXT,
      draft      TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE oauth_identities (
    provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (strftime('%s','now')),
    PRIMARY KEY (provider, subject)
  );

CREATE TABLE oauth_states (
      state_hash TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      verifier   TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    , read_scope INTEGER NOT NULL DEFAULT 0);

CREATE TABLE onboarding_audit (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      action     TEXT NOT NULL,
      detail     TEXT,
      created_at INTEGER NOT NULL
    );

CREATE TABLE onboarding_audit_purge_gate (id INTEGER PRIMARY KEY CHECK (id = 1));

CREATE TABLE onboarding_enrollments (
      tenant_id   TEXT NOT NULL,
      email       TEXT NOT NULL,
      source      TEXT NOT NULL,
      enrolled_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, email)
    );

CREATE TABLE onboarding_policies (
      tenant_id      TEXT PRIMARY KEY,
      policy_version TEXT NOT NULL,
      opted_in_by    TEXT NOT NULL,
      opted_in_at    INTEGER NOT NULL,
      withdrawn_at   INTEGER
    );

CREATE TABLE organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 150),
    kind TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  , search_market TEXT);

CREATE TABLE outreach_llm_usage (
      id            INTEGER PRIMARY KEY,
      tenant_id     TEXT NOT NULL,
      message_id    TEXT,
      purpose       TEXT NOT NULL,
      vendor        TEXT,
      requested_model TEXT,
      model         TEXT,
      request_id    TEXT,
      outcome       TEXT NOT NULL,
      input_tokens  INTEGER,
      output_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE outreach_messages (
      id             TEXT PRIMARY KEY,
      tenant_id      TEXT NOT NULL,
      lead_id        TEXT NOT NULL,
      to_email       TEXT NOT NULL,
      subject        TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 150),
      body           TEXT NOT NULL CHECK (length(body) BETWEEN 20 AND 3000),
      status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sending','sent','skipped','uncertain')),
      approved_hash  TEXT,
      attempts       INTEGER NOT NULL DEFAULT 0,
      claimed_at     INTEGER,
      hold_reason    TEXT,
      hold_until     INTEGER,
      hold_policy    TEXT,
      offer_hash     TEXT,
      sent_at        INTEGER,
      gmail_id       TEXT,
      error          TEXT CHECK (error IS NULL OR length(error) <= 200),
      created_at     INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), thread_id TEXT, test INTEGER NOT NULL DEFAULT 0, reply_checked_at INTEGER, words_rev INTEGER NOT NULL DEFAULT 0, smtp_message_id TEXT, sent_manually_at INTEGER, followup_sent_manually_at INTEGER, whatsapp_to TEXT, sent_from TEXT, insert_seq INTEGER,
      UNIQUE (tenant_id, lead_id)
    );

CREATE TABLE outreach_settings (
      tenant_id      TEXT PRIMARY KEY,
      sender_name    TEXT NOT NULL CHECK (length(sender_name) BETWEEN 1 AND 100),
      postal_address TEXT NOT NULL CHECK (length(postal_address) BETWEEN 10 AND 300)
    , booking_url TEXT);

CREATE TABLE outreach_signal_context (
    message_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    scan_job_id TEXT NOT NULL,
    signal TEXT,
    signals_json TEXT,
    signal_kind TEXT,
    source_kind TEXT,
    source_url TEXT,
    collectors_json TEXT,
    captured_at INTEGER NOT NULL
  );

CREATE TABLE phone_suppressions (
    tenant_id  TEXT NOT NULL,
    phone      TEXT NOT NULL CHECK (length(phone) BETWEEN 8 AND 15),
    reason     TEXT NOT NULL CHECK (reason IN ('unsubscribe','manual')),
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (tenant_id, phone)
  );

CREATE TABLE plan_interest (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 40),
      created_at INTEGER NOT NULL,
      notified_at INTEGER
    );

CREATE TABLE play_alerts (
    tenant_id   TEXT NOT NULL,
    entity_key  TEXT NOT NULL,
    play_kind   TEXT NOT NULL CHECK (play_kind IN ('watch','monitor')),
    play_id     TEXT NOT NULL,
    job_id      TEXT NOT NULL,
    event_date  TEXT,
    signal_kind TEXT,
    domain_key  TEXT,
    at          INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, entity_key)
  );

CREATE TABLE play_research_sources (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
 input_json TEXT NOT NULL, query_snapshot TEXT NOT NULL, offer_snapshot TEXT NOT NULL,
 play_created_at INTEGER NOT NULL, icp_snapshot TEXT, offer_source TEXT NOT NULL,
 source_check TEXT NOT NULL, person_check TEXT, created_at INTEGER NOT NULL,
 UNIQUE(tenant_id,job_id,fingerprint)
);

CREATE TABLE preview_claim_events (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('claimed','already','claimed_other_workspace','foreign','unverified','expired','unknown')),
    created_at INTEGER NOT NULL
  );

CREATE TABLE preview_claims (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seller_tenant_id TEXT NOT NULL,
    recipient_email TEXT NOT NULL CHECK (length(recipient_email) <= 254),
    business TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_by_tenant TEXT,
    claimed_at INTEGER
  );

CREATE TABLE published_work_email_display (
    tenant_id TEXT NOT NULL,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    jurisdiction TEXT NOT NULL CHECK (jurisdiction IN ('CA','GB')),
    person TEXT NOT NULL CHECK (length(person) <= 120),
    address TEXT NOT NULL CHECK (length(address) <= 254),
    source_url TEXT NOT NULL CHECK (length(source_url) <= 500),
    PRIMARY KEY (tenant_id, lead_id, person, address)
  );

CREATE TABLE rate_limits (
      key TEXT PRIMARY KEY CHECK (length(key) <= 300),
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );

CREATE TABLE reopen_messages (
      tenant_id  TEXT NOT NULL,
      thread_id  TEXT NOT NULL,
      lead_id    TEXT NOT NULL,
      to_email   TEXT NOT NULL,
      body       TEXT NOT NULL CHECK (length(body) BETWEEN 20 AND 3000),
      status     TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sent','skipped')),
      gmail_id   TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      sent_at    INTEGER,
      PRIMARY KEY (tenant_id, thread_id)
    );

CREATE TABLE reply_drafts (
      thread_id  TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      draft      TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','edited','copied','posted')),
      updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE reply_queries (
      tenant_id  TEXT NOT NULL,
      query      TEXT NOT NULL,
      position   INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, query)
    );

CREATE TABLE reply_threads (
      id           TEXT PRIMARY KEY,
      tenant_id    TEXT NOT NULL,
      platform     TEXT NOT NULL CHECK (platform IN ('reddit','x')),
      url          TEXT NOT NULL,
      title        TEXT NOT NULL,
      quote        TEXT NOT NULL,
      query        TEXT NOT NULL,
      date         TEXT,
      login_walled INTEGER NOT NULL DEFAULT 0,
      buyer_intent TEXT CHECK (buyer_intent IS NULL OR buyer_intent IN ('yes','no','uncertain')),
      created_at   INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      UNIQUE (tenant_id, url)
    );

CREATE TABLE scan_jobs (
      id            TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
      business_name TEXT NOT NULL CHECK (length(business_name) BETWEEN 1 AND 150),
      industry      TEXT NOT NULL CHECK (length(industry) BETWEEN 1 AND 100),
      location      TEXT NOT NULL CHECK (length(location) BETWEEN 1 AND 100),
      attempts      INTEGER NOT NULL DEFAULT 0,
      error         TEXT CHECK (error IS NULL OR length(error) <= 200),
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      claimed_at    INTEGER,
      finished_at   INTEGER
    , funded_by TEXT NOT NULL DEFAULT 'user', search_accepted_at INTEGER, search_claimed_at INTEGER, search_saved_at INTEGER, search_viewed_at INTEGER, search_shown_at INTEGER, search_ready_at INTEGER, search_left_at INTEGER, seller TEXT, offer TEXT CHECK (offer IS NULL OR length(offer) <= 150), offer_set_at INTEGER, watch_id TEXT, candidates INTEGER, needs_review INTEGER, dropped INTEGER, run_budget TEXT, estimate TEXT, spend_reserved_usd REAL, engine_search_id TEXT CHECK (engine_search_id IS NULL OR length(engine_search_id) <= 64), run_on TEXT CHECK (run_on IS NULL OR length(run_on) <= 40), ran_on TEXT CHECK (ran_on IS NULL OR length(ran_on) <= 40), live_progress TEXT CHECK (live_progress IS NULL OR length(live_progress) <= 6000), operation_key TEXT CHECK (operation_key IS NULL OR length(operation_key) BETWEEN 8 AND 128), operation_hash TEXT CHECK (operation_hash IS NULL OR length(operation_hash) = 64), drop_reasons TEXT, verified INTEGER, query TEXT CHECK (query IS NULL OR length(query) <= 600), icp TEXT CHECK (icp IS NULL OR length(icp) <= 4000), icp_inferred INTEGER, sources TEXT CHECK (sources IS NULL OR length(sources) <= 2000), csv_domain TEXT CHECK (csv_domain IS NULL OR length(csv_domain) <= 253), batch_id TEXT, enrich_started_at INTEGER, enrich_finished_at INTEGER, insert_seq INTEGER, spend_cap_usd REAL CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= 125)), spend_cap_reserved_usd REAL NOT NULL DEFAULT 0 CHECK (spend_cap_reserved_usd >= 0), spend_cap_refusals INTEGER NOT NULL DEFAULT 0);

CREATE TABLE scan_model_calls (
    tenant_id TEXT NOT NULL,
    job_id TEXT REFERENCES scan_jobs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    stage TEXT NOT NULL CHECK (length(stage) <= 40),
    method TEXT NOT NULL,
    model_requested TEXT CHECK (model_requested IS NULL OR length(model_requested) <= 100),
    model_served TEXT CHECK (model_served IS NULL OR length(model_served) <= 100),
    input_tokens INTEGER,
    output_tokens INTEGER,
    outcome TEXT NOT NULL,
    max_tokens INTEGER,
    prompt_chars INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );

CREATE TABLE scan_native_search_calls (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scan_job_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  allowance INTEGER NOT NULL CHECK (allowance >= 0 AND allowance <= 15),
  used INTEGER CHECK (used IS NULL OR (used >= 0 AND used <= allowance))
);

CREATE TABLE scan_run_report (
    job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    report TEXT NOT NULL CHECK (length(report) <= 120000),
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (job_id, attempt)
  );

CREATE TABLE scan_source_runs (
      job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      collector TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence_count INTEGER,
      candidate_count INTEGER,
      verified_count INTEGER,
      review_count INTEGER,
      inserted_count INTEGER NOT NULL,
      PRIMARY KEY (job_id, attempt, collector)
    );

CREATE TABLE scan_source_stats (
    job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    collector TEXT NOT NULL,
    queries TEXT CHECK (queries IS NULL OR length(queries) <= 2000),
    query_source TEXT CHECK (query_source IS NULL OR query_source IN ('model','fallback')),
    searches_attempted INTEGER,
    searches_ok INTEGER,
    searches_failed TEXT CHECK (searches_failed IS NULL OR length(searches_failed) <= 200),
    searches_not_attempted TEXT CHECK (searches_not_attempted IS NULL OR length(searches_not_attempted) <= 200),
    hits_raw INTEGER,
    hits_unique_urls INTEGER,
    hits_complete INTEGER CHECK (hits_complete IS NULL OR hits_complete IN (0,1)),
    fetch_complete INTEGER CHECK (fetch_complete IS NULL OR fetch_complete IN (0,1)),
    fetch_requested INTEGER,
    fetch_outcome TEXT CHECK (fetch_outcome IS NULL OR length(fetch_outcome) <= 40),
    fetch_pages_with_text INTEGER,
    per_query TEXT CHECK (per_query IS NULL OR length(per_query) <= 4000),
    distinct_hosts INTEGER,
    urls_not_fetched INTEGER,
    extracted_candidates INTEGER,
    model_requested TEXT CHECK (model_requested IS NULL OR length(model_requested) <= 100),
    model_served TEXT CHECK (model_served IS NULL OR length(model_served) <= 100),
    model_calls INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    evidence_items INTEGER,
    evidence_with_page_text INTEGER,
    evidence_snippet_only INTEGER,
    PRIMARY KEY (job_id, attempt, collector)
  );

CREATE TABLE scan_spend_calls (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      scan_job_id TEXT NOT NULL,
      attempt     INTEGER NOT NULL,
      kind        TEXT NOT NULL CHECK (length(kind) <= 32),
      reserve_usd REAL NOT NULL CHECK (reserve_usd >= 0),
      actual_usd  REAL CHECK (actual_usd IS NULL OR actual_usd >= 0),
      status      TEXT NOT NULL CHECK (status IN ('reserved','settled','kept','refused')),
      reason      TEXT CHECK (reason IS NULL OR length(reason) <= 80),
      created_at  INTEGER NOT NULL,
      settled_at  INTEGER
    );

CREATE TABLE scan_traces (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      trace TEXT NOT NULL
    );

CREATE TABLE scheduler_progress (
      tenant_id            TEXT NOT NULL,
      kind                 TEXT NOT NULL CHECK (kind IN ('reply_sync','followups','sequences','first_touch','autopilot')),
      last_attempt_at      INTEGER NOT NULL,
      last_success_at      INTEGER,
      last_error           TEXT CHECK (last_error IS NULL OR length(last_error) <= 200),
      last_outcome         TEXT NOT NULL DEFAULT 'success' CHECK (last_outcome IN ('success','hold','failure')),
      last_hold            TEXT CHECK (last_hold IS NULL OR length(last_hold) <= 40),
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_run_id          TEXT,
      PRIMARY KEY (tenant_id, kind)
    );

CREATE TABLE scheduler_runs (
      id                TEXT PRIMARY KEY,
      started_at        INTEGER NOT NULL,
      finished_at       INTEGER,
      status            TEXT NOT NULL CHECK (status IN ('running','ok','partial','failed','lease_lost')),
      lease_owner       TEXT NOT NULL,
      lease_generation  INTEGER NOT NULL,
      tenants_attempted INTEGER NOT NULL DEFAULT 0,
      tenants_failed    INTEGER NOT NULL DEFAULT 0,
      error             TEXT CHECK (error IS NULL OR length(error) <= 200)
    );

CREATE TABLE seller_decisions (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL, job_id TEXT NOT NULL,
 site TEXT NOT NULL, offer_id TEXT NOT NULL, hypothesis_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('persona','industry','size','location','disqualifier','pain')),
 text TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('confirm','reject')),
 source_url TEXT, source_quote TEXT, source_checked_at INTEGER,
 created_at INTEGER NOT NULL, version INTEGER NOT NULL CHECK (version = 1),
 UNIQUE(tenant_id,job_id,offer_id,hypothesis_id)
);

CREATE TABLE seo_audits (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, domain TEXT NOT NULL,
    results TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );

CREATE TABLE seo_briefs (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      topic      TEXT NOT NULL CHECK (length(topic) BETWEEN 3 AND 300),
      brief      TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE seo_index_configs (
      tenant_id   TEXT PRIMARY KEY,
      domain      TEXT NOT NULL,
      next_run_at INTEGER
    );

CREATE TABLE seo_index_keywords (
      tenant_id  TEXT NOT NULL,
      keyword    TEXT NOT NULL CHECK (length(keyword) BETWEEN 1 AND 120),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, keyword)
    );

CREATE TABLE seo_index_results (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      keyword    TEXT NOT NULL,
      indexed    INTEGER NOT NULL,
      top_url    TEXT,
      checked_at INTEGER NOT NULL,
      domain     TEXT
    );

CREATE TABLE seo_index_runs (
      tenant_id TEXT NOT NULL,
      ran_at    INTEGER NOT NULL,
      searches  INTEGER NOT NULL
    );

CREATE TABLE sequence_linkedin_steps (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      sequence_id TEXT NOT NULL,
      lead_id     TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('connect','message')),
      body        TEXT NOT NULL CHECK (length(body) <= 3000),
      profile_url TEXT CHECK (profile_url IS NULL OR length(profile_url) <= 500),
      person_name TEXT CHECK (person_name IS NULL OR length(person_name) <= 150),
      status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','skipped')),
      done_at     INTEGER,
      replied_at  INTEGER,
      created_at  INTEGER NOT NULL,
      UNIQUE (tenant_id, sequence_id, kind)
    );

CREATE TABLE sequence_settings (
      tenant_id      TEXT PRIMARY KEY,
      test_addresses TEXT NOT NULL DEFAULT '[]',
      auto_policy    TEXT,
      auto_policy_at INTEGER
    );

CREATE TABLE sequence_steps (
      tenant_id     TEXT NOT NULL,
      sequence_id   TEXT NOT NULL,
      step          INTEGER NOT NULL CHECK (step BETWEEN 1 AND 3),
      subject       TEXT NOT NULL,
      body          TEXT NOT NULL,
      approved_hash TEXT,
      status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sending','sent','uncertain')),
      gmail_id      TEXT,
      claimed_at    INTEGER,
      sent_at       INTEGER,
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, sequence_id, step)
    );

CREATE TABLE sequences (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      lead_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      to_email    TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','active','replied','done','stopped')),
      stop_reason TEXT CHECK (stop_reason IS NULL OR length(stop_reason) <= 40),
      created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), policy TEXT, claims_hash TEXT,
      UNIQUE (tenant_id, lead_id)
    );

CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER DEFAULT (unixepoch()),
      expires_at INTEGER NOT NULL
    , active_tenant_id TEXT, public_id TEXT, last_seen_at INTEGER, device TEXT, revoked_at INTEGER, revoked_by TEXT, revoke_reason TEXT, authed_at INTEGER);

CREATE TABLE source_reviews (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, lead_id TEXT NOT NULL,
 input_json TEXT NOT NULL, fetch_status TEXT NOT NULL, quote_match INTEGER NOT NULL,
 company_named INTEGER NOT NULL, contact_match INTEGER NOT NULL, checked_at INTEGER NOT NULL
 );

CREATE TABLE stripe_ended_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      ended_at INTEGER
    );

CREATE TABLE stripe_events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      processed_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , pending_subscription TEXT, pending_status TEXT, pending_at INTEGER);

CREATE TABLE suppressions (
      tenant_id  TEXT NOT NULL,
      email      TEXT NOT NULL,
      reason     TEXT NOT NULL CHECK (reason IN ('unsubscribe','manual','bounce')),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, email)
    );

CREATE TABLE system_mail_outbox (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE tenant_competitors (
    tenant_id TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, name)
  );

CREATE TABLE tenant_connections (
      tenant_id    TEXT NOT NULL,
      name         TEXT NOT NULL CHECK (length(name) <= 200),
      linkedin_url TEXT NOT NULL,
      company      TEXT CHECK (company IS NULL OR length(company) <= 200),
      position     TEXT CHECK (position IS NULL OR length(position) <= 200),
      connected_on TEXT CHECK (connected_on IS NULL OR length(connected_on) <= 20),
      imported_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, linkedin_url)
    );

CREATE TABLE tenant_connectors (
      tenant_id    TEXT NOT NULL,
      connector    TEXT NOT NULL,
      ciphertext   TEXT NOT NULL,
      last4        TEXT NOT NULL,
      enabled      INTEGER NOT NULL DEFAULT 1,
      created_at   INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, connector)
    );

CREATE TABLE tenant_llm_keys (
      tenant_id    TEXT NOT NULL,
      vendor       TEXT NOT NULL CHECK (vendor IN ('anthropic','openai')),
      ciphertext   TEXT NOT NULL,
      last4        TEXT NOT NULL,
      validated_at INTEGER NOT NULL,
      created_at   INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, vendor)
    );

CREATE TABLE tenant_memory (
      tenant_id   TEXT PRIMARY KEY,
      icp         TEXT NOT NULL DEFAULT '' CHECK (length(icp) <= 600),
      positioning TEXT NOT NULL DEFAULT '' CHECK (length(positioning) <= 600),
      tone        TEXT NOT NULL DEFAULT '' CHECK (length(tone) <= 200),
      exclusions  TEXT NOT NULL DEFAULT '[]',
      objections  TEXT NOT NULL DEFAULT '[]',
      updated_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    , forgotten_replies TEXT NOT NULL DEFAULT '[]');

CREATE TABLE tenant_plans (
      tenant_id TEXT PRIMARY KEY,
      plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro')),
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT
    , stripe_event_at INTEGER, stripe_reconcile_at INTEGER, subscription_status TEXT, checkout_key TEXT, checkout_started_at INTEGER, checkout_session_id TEXT);

CREATE TABLE tenant_spend_pools (
    tenant_id TEXT NOT NULL, period TEXT NOT NULL CHECK (length(period) <= 12),
    reserved_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0), reported_usd REAL NOT NULL DEFAULT 0 CHECK (reported_usd >= 0),
    calls INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, period)
  );

CREATE TABLE tenant_tombstone_keys (
      deleted_tenant TEXT NOT NULL,
      tbl            TEXT NOT NULL,
      key            TEXT NOT NULL,
      PRIMARY KEY (tbl, key)
    );

CREATE TABLE tenant_tombstones (
      deleted_tenant TEXT PRIMARY KEY,
      requested_at   INTEGER NOT NULL,
      requested_by   TEXT NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 200),
      state          TEXT NOT NULL CHECK (state IN ('requested','revoked','cancelled','erased','completed')),
      policy         TEXT NOT NULL,
      retained       TEXT,
      completed_at   INTEGER
    );

CREATE TABLE tinyfish_usage (day TEXT NOT NULL, tenant_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('search','fetch')), n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, tenant_id, kind));

CREATE TABLE trial_budget_lock (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL DEFAULT 0);

CREATE TABLE trial_reservations (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      job_id      TEXT,
      reserve_usd REAL NOT NULL CHECK (reserve_usd > 0),
      day         INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      settled_at  INTEGER,
      settled_attempt INTEGER
    , kind TEXT NOT NULL DEFAULT 'scan' CHECK (kind IN ('scan', 'site_read')), spent_usd REAL CHECK (spent_usd IS NULL OR spent_usd >= 0), given_back_at INTEGER);

CREATE TABLE trial_scans (
      tenant_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );

CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      business_name TEXT,
      sells TEXT,
      website TEXT,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at INTEGER DEFAULT (unixepoch())
    , buyer_profile TEXT, email_verified_at INTEGER, email_confirmation_required INTEGER NOT NULL DEFAULT 0, timezone TEXT, skip_kinds TEXT);

CREATE TABLE warm_user_paths (
      id           TEXT PRIMARY KEY,
      tenant_id    TEXT NOT NULL,
      lead_id      TEXT NOT NULL,
      contact_url  TEXT NOT NULL,
      mutual_name  TEXT NOT NULL CHECK (length(mutual_name) <= 200),
      note         TEXT CHECK (note IS NULL OR length(note) <= 500),
      created_at   INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), insert_seq INTEGER,
      UNIQUE (tenant_id, lead_id, contact_url, mutual_name)
    );

CREATE TABLE watch_seen (
    watch_id   TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
    seen_key   TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (watch_id, seen_key)
  );

CREATE TABLE watches (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    query       TEXT NOT NULL,
    icp         TEXT NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER NOT NULL,
    last_run_at INTEGER,
    paused_reason TEXT,
    created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  , run_budget TEXT);

CREATE TABLE work_email_lookups (
      tenant_id  TEXT NOT NULL,
      lead_id    TEXT NOT NULL,
      target     TEXT NOT NULL CHECK (length(target) <= 200),
      status     TEXT NOT NULL CHECK (status IN ('pending','verified','published','unverified','not_found','not_us','rejected','error','uncertain')),
      provider   TEXT CHECK (provider IS NULL OR provider IN ('site','apollo','pdl')),
      address    TEXT CHECK (address IS NULL OR length(address) <= 254),
      detail     TEXT CHECK (detail IS NULL OR length(detail) <= 300),
      source_url TEXT CHECK (source_url IS NULL OR length(source_url) <= 500),
      checked_at INTEGER,
      updated_at INTEGER NOT NULL, mailbox_check TEXT CHECK (mailbox_check IS NULL OR mailbox_check IN ('pending','valid','catch_all','undeliverable','uncertain','refused')), mailbox_verifier TEXT CHECK (mailbox_verifier IS NULL OR length(mailbox_verifier) <= 40), mailbox_checked_at INTEGER,
      CHECK ((address IS NOT NULL) = (status IN ('verified','published','unverified'))),
      CHECK (status <> 'verified' OR (COALESCE(provider, '') = 'apollo' AND checked_at IS NOT NULL)),
      CHECK (status <> 'published' OR (COALESCE(provider, '') = 'site' AND source_url IS NOT NULL)),
      CHECK (status <> 'unverified' OR COALESCE(provider, '') IN ('apollo','pdl')),
      PRIMARY KEY (tenant_id, lead_id, target)
    );

CREATE TABLE work_queue (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        not_before INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER,
        lease_expires_at INTEGER,
        claim_token INTEGER,
        last_error TEXT,
        dedupe_key TEXT,
        claimed_by TEXT,
        claim_log TEXT
      );

CREATE TABLE work_queue_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);

CREATE TABLE worker_catalog (
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    code_hash TEXT NOT NULL CHECK (length(code_hash) = 64),
    effect TEXT NOT NULL CHECK (effect IN ('none', 'draft', 'send', 'spend')),
    state_version INTEGER NOT NULL,
    definition TEXT NOT NULL CHECK (length(definition) <= 65536),
    registered_by TEXT NOT NULL CHECK (length(registered_by) <= 80),
    registered_at INTEGER NOT NULL,
    PRIMARY KEY (name, version)
  );

CREATE TABLE worker_deployments (
    name TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'draining', 'stopped', 'failed')),
    generation INTEGER NOT NULL,
    max_in_flight INTEGER NOT NULL,
    per_tenant_in_flight INTEGER NOT NULL,
    max_backlog INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL,
    drain_deadline INTEGER,
    failures INTEGER NOT NULL DEFAULT 0,
    restarts INTEGER NOT NULL DEFAULT 0,
    restart_after INTEGER,
    reason TEXT CHECK (reason IS NULL OR length(reason) <= 200),
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL CHECK (length(updated_by) <= 80)
  );

CREATE TABLE worker_events (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL CHECK (length(actor) <= 80),
    action TEXT NOT NULL CHECK (length(action) <= 40),
    decision TEXT NOT NULL CHECK (decision IN ('allowed', 'denied')),
    name TEXT CHECK (name IS NULL OR length(name) <= 40),
    version TEXT CHECK (version IS NULL OR length(version) <= 20),
    code_hash TEXT CHECK (code_hash IS NULL OR length(code_hash) = 64),
    generation INTEGER,
    detail TEXT CHECK (detail IS NULL OR length(detail) <= 200)
  );

CREATE TABLE worker_grants (
    tenant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    granted_by TEXT NOT NULL CHECK (length(granted_by) <= 80),
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, name)
  );

CREATE TABLE worker_runs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    actor_id TEXT NOT NULL CHECK (length(actor_id) <= 80),
    status TEXT NOT NULL CHECK (status IN ('queued', 'done', 'failed', 'refused')),
    input TEXT NOT NULL CHECK (length(input) <= 65536),
    version TEXT,
    generation INTEGER,
    output TEXT CHECK (output IS NULL OR length(output) <= 65536),
    error TEXT CHECK (error IS NULL OR length(error) <= 200),
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );

CREATE TABLE workspace_goals (
    tenant_id TEXT NOT NULL PRIMARY KEY,
    description TEXT NOT NULL,
    target REAL NOT NULL,
    due_date TEXT NOT NULL
  );

CREATE TABLE workspace_stall_state (
    tenant_id TEXT PRIMARY KEY,
    gmail_since INTEGER,
    sequences_since INTEGER,
    reply_since INTEGER,
    mail_at INTEGER,
    operator_at INTEGER
  );

CREATE INDEX adv_requests_window ON adv_requests (tenant_id, connector, at);

CREATE INDEX audit_events_at ON audit_events (at);

CREATE INDEX audit_events_seq ON audit_events (seq);

CREATE INDEX audit_events_tenant_at ON audit_events (tenant_id, at);

CREATE INDEX autopilot_audit_action ON autopilot_audit (tenant_id, action);

CREATE INDEX autopilot_audit_lead ON autopilot_audit (tenant_id, lead_id, action);

CREATE INDEX autopilot_audit_tenant ON autopilot_audit (tenant_id, created_at);

CREATE INDEX autopilot_work_due ON autopilot_work (tenant_id, next_at);

CREATE INDEX calcom_bookings_tenant_lead ON calcom_bookings (tenant_id, lead_id, booking_uid);

CREATE INDEX commenter_batches_user ON commenter_batches (user_id, created_at);

CREATE INDEX commenter_rows_batch ON commenter_rows (batch_id);

CREATE INDEX commenter_rows_insert_seq_idx ON commenter_rows (insert_seq);

CREATE INDEX company_events_company ON company_events (tenant_id, company_key);

CREATE INDEX company_events_tenant ON company_events (tenant_id, last_seen_at);

CREATE INDEX company_renewals_due ON company_renewals (tenant_id, renewal_date, company_domain);

CREATE INDEX connector_audit_insert_seq_idx ON connector_audit (insert_seq);

CREATE INDEX connector_audit_tenant ON connector_audit (tenant_id, created_at);

CREATE INDEX consent_ledger_lookup ON consent_ledger (tenant_id, contact, channel, scope);

CREATE INDEX crawl_pages_job ON crawl_pages (scan_job_id);

CREATE INDEX csv_batches_user ON csv_batches (user_id, created_at);

CREATE INDEX csv_rows_batch ON csv_rows (batch_id);

CREATE INDEX email_candidates_tenant_checked ON email_candidates (tenant_id, checked_at);

CREATE INDEX email_tokens_pending ON email_tokens (delivery_due_at, id) WHERE delivery_state = 'queued' AND used_at IS NULL;

CREATE INDEX email_tokens_user ON email_tokens (user_id, purpose);

CREATE UNIQUE INDEX hiring_feed_crawl_company ON hiring_feed_crawl(tenant_id, company_key);

CREATE INDEX hiring_feed_crawl_job ON hiring_feed_crawl(tenant_id, job_id);

CREATE INDEX idx_evidence_copies_tenant ON lead_evidence_copies(tenant_id, expires_at);

CREATE INDEX inbound_messages_key ON inbound_messages (tenant_id, message_key);

CREATE INDEX inbound_messages_outreach ON inbound_messages (tenant_id, outreach_message_id);

CREATE INDEX inbound_messages_tenant_received ON inbound_messages (tenant_id, received_at);

CREATE INDEX inbound_messages_thread ON inbound_messages (tenant_id, thread_id, received_at);

CREATE INDEX inbox_thread_claims_member ON inbox_thread_claims (tenant_id, member_id);

CREATE INDEX invitations_tenant ON invitations (tenant_id, created_at);

CREATE INDEX lead_enrichments_insert_seq_idx ON lead_enrichments (insert_seq);

CREATE INDEX lead_enrichments_lead ON lead_enrichments (lead_id);

CREATE INDEX lead_feedback_active ON lead_feedback (tenant_id, reset_at);

CREATE UNIQUE INDEX lead_feedback_version ON lead_feedback (tenant_id, version);

CREATE INDEX lead_need_evidence_job ON lead_need_evidence (tenant_id, job_id);

CREATE UNIQUE INDEX lead_qualifications_one_per_lead ON lead_qualifications (tenant_id, lead_id);

CREATE UNIQUE INDEX leads_dedup ON leads (scan_job_id, dedup_key) WHERE dedup_key IS NOT NULL;

CREATE INDEX leads_insert_seq_idx ON leads (insert_seq);

CREATE INDEX leads_job ON leads (scan_job_id);

CREATE INDEX leads_job_created ON leads (scan_job_id, created_at);

CREATE INDEX li_results_tenant ON li_results (tenant_id, fetched_at);

CREATE INDEX li_tasks_queue ON li_tasks (tenant_id, status, created_at);

CREATE INDEX li_tasks_served ON li_tasks (tenant_id, served_at);

CREATE INDEX lifecycle_events_email ON lifecycle_events (email);

CREATE INDEX memberships_member ON memberships (member_id);

CREATE INDEX monitor_alerts_monitor ON monitor_alerts (monitor_id, at);

CREATE INDEX monitor_events_entity ON monitor_events (user_id, entity_key);

CREATE INDEX monitor_runs_job ON monitor_runs (job_id);

CREATE INDEX monitor_runs_monitor ON monitor_runs (monitor_id, ran_at);

CREATE INDEX monitors_due ON monitors (enabled, next_run_at);

CREATE INDEX newsjacks_tenant ON newsjacks (tenant_id, created_at);

CREATE INDEX onboarding_audit_tenant ON onboarding_audit (tenant_id, created_at);

CREATE INDEX outreach_messages_insert_seq_idx ON outreach_messages (insert_seq);

CREATE INDEX outreach_messages_tenant_sent ON outreach_messages (tenant_id, sent_at);

CREATE INDEX outreach_tenant ON outreach_messages (tenant_id, status);

CREATE INDEX phone_suppressions_phone ON phone_suppressions (phone);

CREATE INDEX play_research_sources_play ON play_research_sources(tenant_id,job_id,created_at);

CREATE INDEX preview_claim_events_claim ON preview_claim_events (claim_id);

CREATE INDEX preview_claims_recipient ON preview_claims (recipient_email);

CREATE INDEX rate_limits_reset ON rate_limits (reset_at);

CREATE INDEX reply_threads_tenant ON reply_threads (tenant_id, created_at);

CREATE INDEX scan_jobs_accepted ON scan_jobs (search_accepted_at) WHERE search_accepted_at IS NOT NULL;

CREATE INDEX scan_jobs_enriching ON scan_jobs (enrich_started_at) WHERE enrich_finished_at IS NULL;

CREATE INDEX scan_jobs_insert_seq_idx ON scan_jobs (insert_seq);

CREATE UNIQUE INDEX scan_jobs_operation_key ON scan_jobs (user_id, operation_key) WHERE operation_key IS NOT NULL;

CREATE INDEX scan_jobs_pending_trial ON scan_jobs (user_id, created_at) WHERE status = 'pending' AND funded_by = 'trial';

CREATE INDEX scan_jobs_pending_user ON scan_jobs (user_id, created_at) WHERE status = 'pending';

CREATE INDEX scan_jobs_status ON scan_jobs (status, created_at);

CREATE INDEX scan_jobs_user ON scan_jobs (user_id, created_at);

CREATE INDEX scan_jobs_user_claimed ON scan_jobs (user_id, claimed_at);

CREATE INDEX scan_jobs_user_finished ON scan_jobs (user_id, finished_at);

CREATE UNIQUE INDEX scan_model_calls_job ON scan_model_calls(job_id, attempt, seq);

CREATE INDEX scan_native_search_calls_job ON scan_native_search_calls(user_id,scan_job_id);

CREATE INDEX scan_spend_calls_job ON scan_spend_calls (user_id, scan_job_id);

CREATE INDEX scan_traces_created ON scan_traces (created_at);

CREATE INDEX scan_traces_tenant ON scan_traces (tenant_id, created_at);

CREATE INDEX scheduler_runs_started ON scheduler_runs (started_at);

CREATE INDEX seller_decisions_recall ON seller_decisions(tenant_id,site,created_at,id);

CREATE INDEX seo_briefs_tenant ON seo_briefs (tenant_id, created_at);

CREATE INDEX seo_index_results_domain ON seo_index_results (tenant_id, domain, keyword, checked_at);

CREATE INDEX seo_index_results_tenant ON seo_index_results (tenant_id, keyword, checked_at);

CREATE INDEX sequence_linkedin_steps_tenant ON sequence_linkedin_steps (tenant_id, status);

CREATE INDEX sequences_tenant ON sequences (tenant_id, status);

CREATE INDEX sessions_expires ON sessions (expires_at);

CREATE UNIQUE INDEX sessions_public_id ON sessions (public_id);

CREATE INDEX sessions_user ON sessions (user_id);

CREATE INDEX source_reviews_tenant ON source_reviews(tenant_id,lead_id);

CREATE INDEX stripe_pending ON stripe_events (pending_subscription, pending_at) WHERE pending_subscription IS NOT NULL;

CREATE INDEX suppressions_email ON suppressions (email);

CREATE INDEX system_mail_outbox_created ON system_mail_outbox (created_at);

CREATE INDEX tenant_connections_tenant ON tenant_connections (tenant_id);

CREATE INDEX tenant_plans_customer ON tenant_plans (stripe_customer_id);

CREATE INDEX trial_reservations_day ON trial_reservations (day, tenant_id);

CREATE UNIQUE INDEX trial_reservations_given_back ON trial_reservations (tenant_id) WHERE given_back_at IS NOT NULL;

CREATE INDEX trial_scans_ip ON trial_scans (ip_hash, created_at);

CREATE INDEX trial_scans_tenant ON trial_scans (tenant_id, created_at);

CREATE INDEX warm_user_paths_insert_seq_idx ON warm_user_paths (insert_seq);

CREATE INDEX warm_user_paths_lead ON warm_user_paths (tenant_id, lead_id);

CREATE INDEX watches_due ON watches (active, next_run_at);

CREATE INDEX work_email_lookups_mailbox_checked ON work_email_lookups (tenant_id, mailbox_checked_at);

CREATE INDEX work_queue_claimable
        ON work_queue(status, not_before, created_at);

CREATE UNIQUE INDEX work_queue_dedupe
        ON work_queue(tenant_id, kind, dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('pending','claimed');

CREATE INDEX worker_events_at ON worker_events (at);

CREATE INDEX worker_runs_tenant ON worker_runs (tenant_id, created_at);

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
    WHEN NOT EXISTS (SELECT 1 FROM audit_purge_gate)
    BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;

CREATE TRIGGER commenter_rows_insert_seq AFTER INSERT ON commenter_rows WHEN NEW.insert_seq IS NULL BEGIN UPDATE commenter_rows SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM commenter_rows) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER connector_audit_insert_seq AFTER INSERT ON connector_audit WHEN NEW.insert_seq IS NULL BEGIN UPDATE connector_audit SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM connector_audit) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER evidence_purge_audit_no_delete BEFORE DELETE ON evidence_purge_audit BEGIN SELECT RAISE(ABORT, 'purge audit is append-only'); END;

CREATE TRIGGER evidence_purge_audit_no_update BEFORE UPDATE ON evidence_purge_audit BEGIN SELECT RAISE(ABORT, 'purge audit is append-only'); END;

CREATE TRIGGER lead_enrichments_insert_seq AFTER INSERT ON lead_enrichments WHEN NEW.insert_seq IS NULL BEGIN UPDATE lead_enrichments SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM lead_enrichments) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER lead_evidence_copies_delete_only_expired BEFORE DELETE ON lead_evidence_copies
  WHEN OLD.expires_at > CAST(strftime('%s','now') AS INTEGER)
   AND NOT EXISTS (SELECT 1 FROM evidence_purge_gate g WHERE g.tenant_id = OLD.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'evidence copy is still within its retention period'); END;

CREATE TRIGGER lead_evidence_copies_no_update BEFORE UPDATE ON lead_evidence_copies
  BEGIN SELECT RAISE(ABORT, 'evidence copies are immutable'); END;

CREATE TRIGGER leads_insert_seq AFTER INSERT ON leads WHEN NEW.insert_seq IS NULL BEGIN UPDATE leads SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM leads) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER leads_only_while_running
    BEFORE INSERT ON leads
    WHEN (SELECT status FROM scan_jobs WHERE id = NEW.scan_job_id) IS NOT 'running'
    BEGIN SELECT RAISE(ABORT, 'leads can only be added to a running job'); END;

CREATE TRIGGER onboarding_audit_no_delete BEFORE DELETE ON onboarding_audit
      WHEN NOT EXISTS (SELECT 1 FROM onboarding_audit_purge_gate)
      BEGIN SELECT RAISE(ABORT, 'onboarding audit is append-only'); END;

CREATE TRIGGER onboarding_audit_no_update BEFORE UPDATE ON onboarding_audit
      WHEN NOT EXISTS (SELECT 1 FROM onboarding_audit_purge_gate)
      BEGIN SELECT RAISE(ABORT, 'onboarding audit is append-only'); END;

CREATE TRIGGER outreach_messages_insert_seq AFTER INSERT ON outreach_messages WHEN NEW.insert_seq IS NULL BEGIN UPDATE outreach_messages SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM outreach_messages) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER outreach_sent_is_final
    BEFORE UPDATE OF status ON outreach_messages
    WHEN OLD.status IN ('sent','skipped') AND NEW.status <> OLD.status
    BEGIN SELECT RAISE(ABORT, 'final outreach status'); END;

CREATE TRIGGER outreach_words_need_rev
    BEFORE UPDATE OF subject, body ON outreach_messages
    WHEN (NEW.subject IS NOT OLD.subject OR NEW.body IS NOT OLD.body) AND NEW.words_rev = OLD.words_rev
    BEGIN SELECT RAISE(ABORT, 'words_rev not bumped'); END;

CREATE TRIGGER scan_jobs_insert_seq AFTER INSERT ON scan_jobs WHEN NEW.insert_seq IS NULL BEGIN UPDATE scan_jobs SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM scan_jobs) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER scan_jobs_transitions
    BEFORE UPDATE OF status ON scan_jobs
    WHEN NOT (
      (OLD.status = 'pending' AND NEW.status = 'running') OR
      (OLD.status = 'running' AND NEW.status IN ('done','failed','pending')) OR
      OLD.status = NEW.status
    )
    BEGIN SELECT RAISE(ABORT, 'illegal scan job status transition'); END;

CREATE TRIGGER search_first_claim AFTER UPDATE OF status ON scan_jobs
    WHEN NEW.status = 'running' AND NEW.search_accepted_at IS NOT NULL AND NEW.search_claimed_at IS NULL
      AND NEW.claimed_at >= NEW.search_accepted_at AND NEW.attempts > 0
    BEGIN
      UPDATE scan_jobs SET search_claimed_at = NEW.claimed_at WHERE id = NEW.id;
    END;

CREATE TRIGGER search_first_save AFTER INSERT ON leads
    BEGIN
      UPDATE scan_jobs SET search_saved_at = NEW.created_at
      WHERE id = NEW.scan_job_id AND search_accepted_at IS NOT NULL AND search_saved_at IS NULL;
    END;

CREATE TRIGGER sequence_sent_final
    BEFORE UPDATE ON sequence_steps
    WHEN OLD.status = 'sent' AND (NEW.status <> 'sent' OR NEW.subject <> OLD.subject OR NEW.body <> OLD.body)
    BEGIN SELECT RAISE(ABORT, 'sent sequence step is final'); END;

CREATE TRIGGER tomb_adv_budget_lock BEFORE INSERT ON adv_budget_lock BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_adv_requests BEFORE INSERT ON adv_requests BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_advanced_consent BEFORE INSERT ON advanced_consent BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_apollo_credit_ledger BEFORE INSERT ON apollo_credit_ledger BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_audit_events BEFORE INSERT ON audit_events BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) AND NOT EXISTS (SELECT 1 FROM audit_closing_gate WHERE tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_autopilot_audit BEFORE INSERT ON autopilot_audit BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_autopilot_launch_policy BEFORE INSERT ON autopilot_launch_policy BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_autopilot_settings BEFORE INSERT ON autopilot_settings BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_autopilot_work BEFORE INSERT ON autopilot_work BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_bounce_records BEFORE INSERT ON bounce_records BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_calcom_bookings BEFORE INSERT ON calcom_bookings BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_calcom_hooks BEFORE INSERT ON calcom_hooks BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_commenter_batches BEFORE INSERT ON commenter_batches BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_commenter_rows BEFORE INSERT ON commenter_rows BEGIN SELECT (SELECT user_id FROM commenter_batches WHERE id = NEW.batch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'commenter_batches' AND key = NEW.batch_id) OR EXISTS (SELECT 1 FROM commenter_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.batch_id); END;

CREATE TRIGGER tomb_company_deals BEFORE INSERT ON company_deals BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_company_events BEFORE INSERT ON company_events BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_company_first_published_email_display BEFORE INSERT ON company_first_published_email_display BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_company_renewals BEFORE INSERT ON company_renewals BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_connector_audit BEFORE INSERT ON connector_audit BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_connector_claims BEFORE INSERT ON connector_claims BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_consent_ledger BEFORE INSERT ON consent_ledger BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_crawl_pages BEFORE INSERT ON crawl_pages BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_crm_push_claims BEFORE INSERT ON crm_push_claims BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_csv_batches BEFORE INSERT ON csv_batches BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_csv_rows BEFORE INSERT ON csv_rows BEGIN SELECT (SELECT user_id FROM csv_batches WHERE id = NEW.batch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'csv_batches' AND key = NEW.batch_id) OR EXISTS (SELECT 1 FROM csv_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.batch_id); END;

CREATE TRIGGER tomb_email_candidates BEFORE INSERT ON email_candidates BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_email_patterns BEFORE INSERT ON email_patterns BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_email_tokens BEFORE INSERT ON email_tokens BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_evidence_purge_audit BEFORE INSERT ON evidence_purge_audit BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_first_party_config_meta BEFORE INSERT ON first_party_config_meta BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_first_party_withdrawals BEFORE INSERT ON first_party_withdrawals BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_followup_messages BEFORE INSERT ON followup_messages BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_followup_threads BEFORE INSERT ON followup_threads BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_gmail_accounts BEFORE INSERT ON gmail_accounts BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_hiring_feed_crawl BEFORE INSERT ON hiring_feed_crawl BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_inbound_messages BEFORE INSERT ON inbound_messages BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_inbox_thread_claims BEFORE INSERT ON inbox_thread_claims BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_inbox_thread_reads BEFORE INSERT ON inbox_thread_reads BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_invitations BEFORE INSERT ON invitations BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_enrichments BEFORE INSERT ON lead_enrichments BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_evidence_copies BEFORE INSERT ON lead_evidence_copies BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_feedback BEFORE INSERT ON lead_feedback BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_need_evidence BEFORE INSERT ON lead_need_evidence BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_qualifications BEFORE INSERT ON lead_qualifications BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_lead_sources BEFORE INSERT ON lead_sources BEGIN SELECT (SELECT (SELECT user_id FROM scan_jobs WHERE id = scan_job_id) FROM leads WHERE id = NEW.lead_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'leads' AND key = NEW.lead_id) OR EXISTS (SELECT 1 FROM leads p0 WHERE p0.id = NEW.lead_id AND EXISTS (SELECT 1 FROM scan_jobs p1 JOIN tenant_tombstones t1 ON t1.deleted_tenant = p1.user_id WHERE p1.id = p0.scan_job_id)); END;

CREATE TRIGGER tomb_leads BEFORE INSERT ON leads BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.scan_job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.scan_job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.scan_job_id); END;

CREATE TRIGGER tomb_li_ext_tokens BEFORE INSERT ON li_ext_tokens BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_li_results BEFORE INSERT ON li_results BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_li_task_gate BEFORE INSERT ON li_task_gate BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_li_tasks BEFORE INSERT ON li_tasks BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_mail_bounce_scan_consent BEFORE INSERT ON mail_bounce_scan_consent BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_mail_read_consent BEFORE INSERT ON mail_read_consent BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_mailbox_connections BEFORE INSERT ON mailbox_connections BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_memberships BEFORE INSERT ON memberships BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_memberships_member_id BEFORE INSERT ON memberships BEGIN SELECT NEW.member_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.member_id); END;

CREATE TRIGGER tomb_monitor_alerts BEFORE INSERT ON monitor_alerts BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_monitor_cursors BEFORE INSERT ON monitor_cursors BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id); END;

CREATE TRIGGER tomb_monitor_events BEFORE INSERT ON monitor_events BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_monitor_runs BEFORE INSERT ON monitor_runs BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id); END;

CREATE TRIGGER tomb_monitor_seen BEFORE INSERT ON monitor_seen BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id); END;

CREATE TRIGGER tomb_monitors BEFORE INSERT ON monitors BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_newsjacks BEFORE INSERT ON newsjacks BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_oauth_identities BEFORE INSERT ON oauth_identities BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_oauth_states BEFORE INSERT ON oauth_states BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_onboarding_audit BEFORE INSERT ON onboarding_audit BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_onboarding_enrollments BEFORE INSERT ON onboarding_enrollments BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_onboarding_policies BEFORE INSERT ON onboarding_policies BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_organizations BEFORE INSERT ON organizations BEGIN SELECT NEW.id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.id); END;

CREATE TRIGGER tomb_outreach_llm_usage BEFORE INSERT ON outreach_llm_usage BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_outreach_messages BEFORE INSERT ON outreach_messages BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_outreach_settings BEFORE INSERT ON outreach_settings BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_outreach_signal_context BEFORE INSERT ON outreach_signal_context BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_phone_suppressions BEFORE INSERT ON phone_suppressions BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_plan_interest BEFORE INSERT ON plan_interest BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_play_alerts BEFORE INSERT ON play_alerts BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_play_research_sources BEFORE INSERT ON play_research_sources BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_published_work_email_display BEFORE INSERT ON published_work_email_display BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_reopen_messages BEFORE INSERT ON reopen_messages BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_reply_drafts BEFORE INSERT ON reply_drafts BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_reply_queries BEFORE INSERT ON reply_queries BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_reply_threads BEFORE INSERT ON reply_threads BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_scan_jobs BEFORE INSERT ON scan_jobs BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_scan_model_calls BEFORE INSERT ON scan_model_calls BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_scan_native_search_calls BEFORE INSERT ON scan_native_search_calls BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_scan_run_report BEFORE INSERT ON scan_run_report BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id); END;

CREATE TRIGGER tomb_scan_source_runs BEFORE INSERT ON scan_source_runs BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id); END;

CREATE TRIGGER tomb_scan_source_stats BEFORE INSERT ON scan_source_stats BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id); END;

CREATE TRIGGER tomb_scan_spend_calls BEFORE INSERT ON scan_spend_calls BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_scan_traces BEFORE INSERT ON scan_traces BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_scheduler_progress BEFORE INSERT ON scheduler_progress BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seller_decisions BEFORE INSERT ON seller_decisions BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_audits BEFORE INSERT ON seo_audits BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_briefs BEFORE INSERT ON seo_briefs BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_index_configs BEFORE INSERT ON seo_index_configs BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_index_keywords BEFORE INSERT ON seo_index_keywords BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_index_results BEFORE INSERT ON seo_index_results BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_seo_index_runs BEFORE INSERT ON seo_index_runs BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_sequence_linkedin_steps BEFORE INSERT ON sequence_linkedin_steps BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_sequence_settings BEFORE INSERT ON sequence_settings BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_sequence_steps BEFORE INSERT ON sequence_steps BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_sequences BEFORE INSERT ON sequences BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_sessions BEFORE INSERT ON sessions BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_source_reviews BEFORE INSERT ON source_reviews BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_stripe_ended_subscriptions BEFORE INSERT ON stripe_ended_subscriptions BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_suppressions BEFORE INSERT ON suppressions BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_system_mail_outbox BEFORE INSERT ON system_mail_outbox BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_tenant_competitors BEFORE INSERT ON tenant_competitors BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_connections BEFORE INSERT ON tenant_connections BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_connectors BEFORE INSERT ON tenant_connectors BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_llm_keys BEFORE INSERT ON tenant_llm_keys BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_memory BEFORE INSERT ON tenant_memory BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_plans BEFORE INSERT ON tenant_plans BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tenant_spend_pools BEFORE INSERT ON tenant_spend_pools BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_tinyfish_usage BEFORE INSERT ON tinyfish_usage BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_trial_reservations BEFORE INSERT ON trial_reservations BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_trial_scans BEFORE INSERT ON trial_scans BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_upd_adv_budget_lock BEFORE UPDATE OF tenant_id ON adv_budget_lock BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_adv_requests BEFORE UPDATE OF tenant_id ON adv_requests BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_advanced_consent BEFORE UPDATE OF tenant_id ON advanced_consent BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_apollo_credit_ledger BEFORE UPDATE OF tenant_id ON apollo_credit_ledger BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_audit_events BEFORE UPDATE OF tenant_id ON audit_events BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_autopilot_audit BEFORE UPDATE OF tenant_id ON autopilot_audit BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_autopilot_launch_policy BEFORE UPDATE OF tenant_id ON autopilot_launch_policy BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_autopilot_settings BEFORE UPDATE OF tenant_id ON autopilot_settings BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_autopilot_work BEFORE UPDATE OF tenant_id ON autopilot_work BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_bounce_records BEFORE UPDATE OF tenant_id ON bounce_records BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_calcom_bookings BEFORE UPDATE OF tenant_id ON calcom_bookings BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_calcom_hooks BEFORE UPDATE OF tenant_id ON calcom_hooks BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_commenter_batches BEFORE UPDATE OF user_id ON commenter_batches BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_commenter_rows BEFORE UPDATE OF batch_id ON commenter_rows BEGIN SELECT (SELECT user_id FROM commenter_batches WHERE id = NEW.batch_id); SELECT (SELECT user_id FROM commenter_batches WHERE id = OLD.batch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.batch_id IS NOT OLD.batch_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'commenter_batches' AND key = NEW.batch_id) OR EXISTS (SELECT 1 FROM commenter_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.batch_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'commenter_batches' AND key = OLD.batch_id) OR EXISTS (SELECT 1 FROM commenter_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.batch_id))); END;

CREATE TRIGGER tomb_upd_company_deals BEFORE UPDATE OF tenant_id ON company_deals BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_company_events BEFORE UPDATE OF tenant_id ON company_events BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_company_first_published_email_display BEFORE UPDATE OF tenant_id ON company_first_published_email_display BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_company_renewals BEFORE UPDATE OF tenant_id ON company_renewals BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_connector_audit BEFORE UPDATE OF tenant_id ON connector_audit BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_connector_claims BEFORE UPDATE OF tenant_id ON connector_claims BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_consent_ledger BEFORE UPDATE OF tenant_id ON consent_ledger BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_crawl_pages BEFORE UPDATE OF tenant_id ON crawl_pages BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_crm_push_claims BEFORE UPDATE OF tenant_id ON crm_push_claims BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_csv_batches BEFORE UPDATE OF user_id ON csv_batches BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_csv_rows BEFORE UPDATE OF batch_id ON csv_rows BEGIN SELECT (SELECT user_id FROM csv_batches WHERE id = NEW.batch_id); SELECT (SELECT user_id FROM csv_batches WHERE id = OLD.batch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.batch_id IS NOT OLD.batch_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'csv_batches' AND key = NEW.batch_id) OR EXISTS (SELECT 1 FROM csv_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.batch_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'csv_batches' AND key = OLD.batch_id) OR EXISTS (SELECT 1 FROM csv_batches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.batch_id))); END;

CREATE TRIGGER tomb_upd_email_candidates BEFORE UPDATE OF tenant_id ON email_candidates BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_email_patterns BEFORE UPDATE OF tenant_id ON email_patterns BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_email_tokens BEFORE UPDATE OF user_id ON email_tokens BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_evidence_purge_audit BEFORE UPDATE OF tenant_id ON evidence_purge_audit BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_first_party_config_meta BEFORE UPDATE OF tenant_id ON first_party_config_meta BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_first_party_withdrawals BEFORE UPDATE OF tenant_id ON first_party_withdrawals BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_followup_messages BEFORE UPDATE OF tenant_id ON followup_messages BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_followup_threads BEFORE UPDATE OF tenant_id ON followup_threads BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_gmail_accounts BEFORE UPDATE OF tenant_id ON gmail_accounts BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_hiring_feed_crawl BEFORE UPDATE OF tenant_id ON hiring_feed_crawl BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_inbound_messages BEFORE UPDATE OF tenant_id ON inbound_messages BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_inbox_thread_claims BEFORE UPDATE OF tenant_id ON inbox_thread_claims BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_inbox_thread_reads BEFORE UPDATE OF tenant_id ON inbox_thread_reads BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_invitations BEFORE UPDATE OF tenant_id ON invitations BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_enrichments BEFORE UPDATE OF tenant_id ON lead_enrichments BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_evidence_copies BEFORE UPDATE OF tenant_id ON lead_evidence_copies BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_feedback BEFORE UPDATE OF tenant_id ON lead_feedback BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_need_evidence BEFORE UPDATE OF tenant_id ON lead_need_evidence BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_qualifications BEFORE UPDATE OF tenant_id ON lead_qualifications BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_lead_sources BEFORE UPDATE OF lead_id ON lead_sources BEGIN SELECT (SELECT (SELECT user_id FROM scan_jobs WHERE id = scan_job_id) FROM leads WHERE id = NEW.lead_id); SELECT (SELECT (SELECT user_id FROM scan_jobs WHERE id = scan_job_id) FROM leads WHERE id = OLD.lead_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.lead_id IS NOT OLD.lead_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'leads' AND key = NEW.lead_id) OR EXISTS (SELECT 1 FROM leads p0 WHERE p0.id = NEW.lead_id AND EXISTS (SELECT 1 FROM scan_jobs p1 JOIN tenant_tombstones t1 ON t1.deleted_tenant = p1.user_id WHERE p1.id = p0.scan_job_id))) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'leads' AND key = OLD.lead_id) OR EXISTS (SELECT 1 FROM leads p0 WHERE p0.id = OLD.lead_id AND EXISTS (SELECT 1 FROM scan_jobs p1 JOIN tenant_tombstones t1 ON t1.deleted_tenant = p1.user_id WHERE p1.id = p0.scan_job_id)))); END;

CREATE TRIGGER tomb_upd_leads BEFORE UPDATE OF scan_job_id ON leads BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.scan_job_id); SELECT (SELECT user_id FROM scan_jobs WHERE id = OLD.scan_job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.scan_job_id IS NOT OLD.scan_job_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.scan_job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.scan_job_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = OLD.scan_job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.scan_job_id))); END;

CREATE TRIGGER tomb_upd_li_ext_tokens BEFORE UPDATE OF tenant_id ON li_ext_tokens BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_li_results BEFORE UPDATE OF tenant_id ON li_results BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_li_task_gate BEFORE UPDATE OF tenant_id ON li_task_gate BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_li_tasks BEFORE UPDATE OF tenant_id ON li_tasks BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_mail_bounce_scan_consent BEFORE UPDATE OF tenant_id ON mail_bounce_scan_consent BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_mail_read_consent BEFORE UPDATE OF tenant_id ON mail_read_consent BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_mailbox_connections BEFORE UPDATE OF tenant_id ON mailbox_connections BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_memberships BEFORE UPDATE OF tenant_id ON memberships BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_memberships_member_id BEFORE UPDATE OF member_id ON memberships BEGIN SELECT NEW.member_id; SELECT OLD.member_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.member_id IS NOT OLD.member_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.member_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.member_id))); END;

CREATE TRIGGER tomb_upd_monitor_alerts BEFORE UPDATE OF user_id ON monitor_alerts BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_monitor_cursors BEFORE UPDATE OF monitor_id ON monitor_cursors BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT (SELECT user_id FROM monitors WHERE id = OLD.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.monitor_id IS NOT OLD.monitor_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = OLD.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.monitor_id))); END;

CREATE TRIGGER tomb_upd_monitor_events BEFORE UPDATE OF user_id ON monitor_events BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_monitor_runs BEFORE UPDATE OF monitor_id ON monitor_runs BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT (SELECT user_id FROM monitors WHERE id = OLD.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.monitor_id IS NOT OLD.monitor_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = OLD.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.monitor_id))); END;

CREATE TRIGGER tomb_upd_monitor_seen BEFORE UPDATE OF monitor_id ON monitor_seen BEGIN SELECT (SELECT user_id FROM monitors WHERE id = NEW.monitor_id); SELECT (SELECT user_id FROM monitors WHERE id = OLD.monitor_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.monitor_id IS NOT OLD.monitor_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = NEW.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.monitor_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'monitors' AND key = OLD.monitor_id) OR EXISTS (SELECT 1 FROM monitors p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.monitor_id))); END;

CREATE TRIGGER tomb_upd_monitors BEFORE UPDATE OF user_id ON monitors BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_newsjacks BEFORE UPDATE OF tenant_id ON newsjacks BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_oauth_identities BEFORE UPDATE OF user_id ON oauth_identities BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_oauth_states BEFORE UPDATE OF tenant_id ON oauth_states BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_onboarding_audit BEFORE UPDATE OF tenant_id ON onboarding_audit BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_onboarding_enrollments BEFORE UPDATE OF tenant_id ON onboarding_enrollments BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_onboarding_policies BEFORE UPDATE OF tenant_id ON onboarding_policies BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_organizations BEFORE UPDATE OF id ON organizations BEGIN SELECT NEW.id; SELECT OLD.id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.id IS NOT OLD.id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.id))); END;

CREATE TRIGGER tomb_upd_outreach_llm_usage BEFORE UPDATE OF tenant_id ON outreach_llm_usage BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_outreach_messages BEFORE UPDATE OF tenant_id ON outreach_messages BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_outreach_settings BEFORE UPDATE OF tenant_id ON outreach_settings BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_outreach_signal_context BEFORE UPDATE OF tenant_id ON outreach_signal_context BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_phone_suppressions BEFORE UPDATE OF tenant_id ON phone_suppressions BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_plan_interest BEFORE UPDATE OF user_id ON plan_interest BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_play_alerts BEFORE UPDATE OF tenant_id ON play_alerts BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_play_research_sources BEFORE UPDATE OF tenant_id ON play_research_sources BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_published_work_email_display BEFORE UPDATE OF tenant_id ON published_work_email_display BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_reopen_messages BEFORE UPDATE OF tenant_id ON reopen_messages BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_reply_drafts BEFORE UPDATE OF tenant_id ON reply_drafts BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_reply_queries BEFORE UPDATE OF tenant_id ON reply_queries BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_reply_threads BEFORE UPDATE OF tenant_id ON reply_threads BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_scan_jobs BEFORE UPDATE OF user_id ON scan_jobs BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_scan_model_calls BEFORE UPDATE OF tenant_id ON scan_model_calls BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_scan_native_search_calls BEFORE UPDATE OF user_id ON scan_native_search_calls BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_scan_run_report BEFORE UPDATE OF job_id ON scan_run_report BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT (SELECT user_id FROM scan_jobs WHERE id = OLD.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.job_id IS NOT OLD.job_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = OLD.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.job_id))); END;

CREATE TRIGGER tomb_upd_scan_source_runs BEFORE UPDATE OF job_id ON scan_source_runs BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT (SELECT user_id FROM scan_jobs WHERE id = OLD.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.job_id IS NOT OLD.job_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = OLD.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.job_id))); END;

CREATE TRIGGER tomb_upd_scan_source_stats BEFORE UPDATE OF job_id ON scan_source_stats BEGIN SELECT (SELECT user_id FROM scan_jobs WHERE id = NEW.job_id); SELECT (SELECT user_id FROM scan_jobs WHERE id = OLD.job_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.job_id IS NOT OLD.job_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = NEW.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.job_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'scan_jobs' AND key = OLD.job_id) OR EXISTS (SELECT 1 FROM scan_jobs p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.job_id))); END;

CREATE TRIGGER tomb_upd_scan_spend_calls BEFORE UPDATE OF user_id ON scan_spend_calls BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_scan_traces BEFORE UPDATE OF tenant_id ON scan_traces BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_scheduler_progress BEFORE UPDATE OF tenant_id ON scheduler_progress BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seller_decisions BEFORE UPDATE OF tenant_id ON seller_decisions BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_audits BEFORE UPDATE OF tenant_id ON seo_audits BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_briefs BEFORE UPDATE OF tenant_id ON seo_briefs BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_index_configs BEFORE UPDATE OF tenant_id ON seo_index_configs BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_index_keywords BEFORE UPDATE OF tenant_id ON seo_index_keywords BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_index_results BEFORE UPDATE OF tenant_id ON seo_index_results BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_seo_index_runs BEFORE UPDATE OF tenant_id ON seo_index_runs BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_sequence_linkedin_steps BEFORE UPDATE OF tenant_id ON sequence_linkedin_steps BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_sequence_settings BEFORE UPDATE OF tenant_id ON sequence_settings BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_sequence_steps BEFORE UPDATE OF tenant_id ON sequence_steps BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_sequences BEFORE UPDATE OF tenant_id ON sequences BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_sessions BEFORE UPDATE OF user_id ON sessions BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_source_reviews BEFORE UPDATE OF tenant_id ON source_reviews BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_stripe_ended_subscriptions BEFORE UPDATE OF tenant_id ON stripe_ended_subscriptions BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_suppressions BEFORE UPDATE OF tenant_id ON suppressions BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_system_mail_outbox BEFORE UPDATE OF user_id ON system_mail_outbox BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_tenant_competitors BEFORE UPDATE OF tenant_id ON tenant_competitors BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_connections BEFORE UPDATE OF tenant_id ON tenant_connections BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_connectors BEFORE UPDATE OF tenant_id ON tenant_connectors BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_llm_keys BEFORE UPDATE OF tenant_id ON tenant_llm_keys BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_memory BEFORE UPDATE OF tenant_id ON tenant_memory BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_plans BEFORE UPDATE OF tenant_id ON tenant_plans BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tenant_spend_pools BEFORE UPDATE OF tenant_id ON tenant_spend_pools BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_tinyfish_usage BEFORE UPDATE OF tenant_id ON tinyfish_usage BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_trial_reservations BEFORE UPDATE OF tenant_id ON trial_reservations BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_trial_scans BEFORE UPDATE OF tenant_id ON trial_scans BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_users BEFORE UPDATE OF id ON users BEGIN SELECT NEW.id; SELECT OLD.id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.id IS NOT OLD.id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.id))); END;

CREATE TRIGGER tomb_upd_warm_user_paths BEFORE UPDATE OF tenant_id ON warm_user_paths BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_watch_seen BEFORE UPDATE OF watch_id ON watch_seen BEGIN SELECT (SELECT user_id FROM watches WHERE id = NEW.watch_id); SELECT (SELECT user_id FROM watches WHERE id = OLD.watch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.watch_id IS NOT OLD.watch_id AND ((EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'watches' AND key = NEW.watch_id) OR EXISTS (SELECT 1 FROM watches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.watch_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'watches' AND key = OLD.watch_id) OR EXISTS (SELECT 1 FROM watches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = OLD.watch_id))); END;

CREATE TRIGGER tomb_upd_watches BEFORE UPDATE OF user_id ON watches BEGIN SELECT NEW.user_id; SELECT OLD.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.user_id IS NOT OLD.user_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.user_id))); END;

CREATE TRIGGER tomb_upd_work_email_lookups BEFORE UPDATE OF tenant_id ON work_email_lookups BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_work_queue BEFORE UPDATE OF tenant_id ON work_queue BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_worker_grants BEFORE UPDATE OF tenant_id ON worker_grants BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_worker_runs BEFORE UPDATE OF tenant_id ON worker_runs BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_workspace_goals BEFORE UPDATE OF tenant_id ON workspace_goals BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_upd_workspace_stall_state BEFORE UPDATE OF tenant_id ON workspace_stall_state BEGIN SELECT NEW.tenant_id; SELECT OLD.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE NEW.tenant_id IS NOT OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id))); END;

CREATE TRIGGER tomb_users BEFORE INSERT ON users BEGIN SELECT NEW.id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.id); END;

CREATE TRIGGER tomb_warm_user_paths BEFORE INSERT ON warm_user_paths BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_watch_seen BEFORE INSERT ON watch_seen BEGIN SELECT (SELECT user_id FROM watches WHERE id = NEW.watch_id); SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstone_keys WHERE tbl = 'watches' AND key = NEW.watch_id) OR EXISTS (SELECT 1 FROM watches p0 JOIN tenant_tombstones t0 ON t0.deleted_tenant = p0.user_id WHERE p0.id = NEW.watch_id); END;

CREATE TRIGGER tomb_watches BEFORE INSERT ON watches BEGIN SELECT NEW.user_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.user_id); END;

CREATE TRIGGER tomb_work_email_lookups BEFORE INSERT ON work_email_lookups BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_work_queue BEFORE INSERT ON work_queue BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_worker_grants BEFORE INSERT ON worker_grants BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_worker_runs BEFORE INSERT ON worker_runs BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_workspace_goals BEFORE INSERT ON workspace_goals BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER tomb_workspace_stall_state BEFORE INSERT ON workspace_stall_state BEGIN SELECT NEW.tenant_id; SELECT RAISE(ABORT, 'tenant deleted') WHERE EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id); END;

CREATE TRIGGER warm_user_paths_insert_seq AFTER INSERT ON warm_user_paths WHEN NEW.insert_seq IS NULL BEGIN UPDATE warm_user_paths SET insert_seq = (SELECT coalesce(max(insert_seq), 0) + 1 FROM warm_user_paths) WHERE rowid = NEW.rowid; END;

CREATE TRIGGER worker_catalog_no_update BEFORE UPDATE ON worker_catalog BEGIN SELECT RAISE(ABORT, 'worker catalog entries are immutable'); END;

CREATE TRIGGER worker_events_no_delete BEFORE DELETE ON worker_events BEGIN SELECT RAISE(ABORT, 'worker events are append-only'); END;

CREATE TRIGGER worker_events_no_update BEFORE UPDATE ON worker_events BEGIN SELECT RAISE(ABORT, 'worker events are append-only'); END;

-- Thesis ledger (src/shared/thesisLedger.ts, src/server/thesis/): one living thesis per subject (asset or theme),
-- revised by an agent or the operator. thesis_views is the head row; thesis_revisions and thesis_evidence are
-- append-only; thesis_claims keep one id from the revision that added them to the one that retired them. Checks,
-- observed values and evidence sources are jsonb (db.ts runs with fetch_types off). Not intel_theses (frozen operator
-- text) and not ledger_entries (the opportunity decision ledger). Apply after 030; safe to re-run.

create table if not exists thesis_views (
  id           text        primary key,
  subject_kind text        not null check (subject_kind in ('asset', 'theme')),
  subject_key  text        not null,
  status       text        not null check (status in ('open', 'invalidated', 'closed')),
  stance       text        not null check (stance in ('long', 'short', 'neutral')),
  head_rev     integer     not null check (head_rev >= 1),
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
-- At most one living thesis per subject; invalidated and closed ones stay as history.
create unique index if not exists thesis_views_open_subject_idx on thesis_views (subject_kind, subject_key) where status = 'open';
create index if not exists thesis_views_subject_idx on thesis_views (subject_kind, subject_key, updated_at desc);
create index if not exists thesis_views_status_idx on thesis_views (status, updated_at desc);

create table if not exists thesis_revisions (
  thesis_id text        not null references thesis_views (id),
  rev       integer     not null check (rev >= 1),
  at        timestamptz not null,
  author    text        not null check (author in ('agent', 'operator', 'system')),
  run_id    text,
  stance    text        not null check (stance in ('long', 'short', 'neutral')),
  summary   text        not null,
  reason    text        not null,
  primary key (thesis_id, rev)
);
create index if not exists thesis_revisions_run_idx on thesis_revisions (run_id) where run_id is not null;

create table if not exists thesis_claims (
  id          text        primary key,
  -- Insertion order: claims of one revision keep the order they were submitted in.
  seq         bigint      generated always as identity,
  thesis_id   text        not null references thesis_views (id),
  kind        text        not null check (kind in ('claim', 'invalidation')),
  text        text        not null,
  check_def   jsonb       not null,
  status      text        not null check (status in ('supported', 'contradicted', 'unknown', 'triggered', 'clear')),
  added_rev   integer     not null check (added_rev >= 1),
  retired_rev integer     check (retired_rev >= added_rev),
  checked_at  timestamptz,
  last_value  jsonb
);
create index if not exists thesis_claims_thesis_idx on thesis_claims (thesis_id, seq);

create table if not exists thesis_evidence (
  id         text        primary key,
  seq        bigint      generated always as identity,
  thesis_id  text        not null references thesis_views (id),
  claim_id   text        references thesis_claims (id),
  kind       text        not null check (kind in ('web', 'tape', 'record')),
  polarity   text        not null check (polarity in ('confirms', 'contradicts', 'neutral')),
  at         timestamptz not null,
  run_id     text,
  note       text        not null default '',
  source     jsonb       not null,
  dedupe_key text        not null,
  unique (thesis_id, dedupe_key)
);
create index if not exists thesis_evidence_thesis_idx on thesis_evidence (thesis_id, at desc, seq desc);
create index if not exists thesis_evidence_claim_idx on thesis_evidence (claim_id, at desc) where claim_id is not null;

-- Revisions and evidence are history: the database refuses to rewrite them.
create or replace function thesis_ledger_append_only() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only (% refused)', tg_table_name, tg_op;
end;
$$;
drop trigger if exists thesis_revisions_no_update_delete on thesis_revisions;
create trigger thesis_revisions_no_update_delete before update or delete on thesis_revisions
  for each row execute function thesis_ledger_append_only();
drop trigger if exists thesis_revisions_no_truncate on thesis_revisions;
create trigger thesis_revisions_no_truncate before truncate on thesis_revisions
  for each statement execute function thesis_ledger_append_only();
drop trigger if exists thesis_evidence_no_update_delete on thesis_evidence;
create trigger thesis_evidence_no_update_delete before update or delete on thesis_evidence
  for each row execute function thesis_ledger_append_only();
drop trigger if exists thesis_evidence_no_truncate on thesis_evidence;
create trigger thesis_evidence_no_truncate before truncate on thesis_evidence
  for each statement execute function thesis_ledger_append_only();

-- 022_enable_rls.sql: every public table has RLS on (no policies: the app's role bypasses it).
alter table thesis_views enable row level security;
alter table thesis_revisions enable row level security;
alter table thesis_claims enable row level security;
alter table thesis_evidence enable row level security;

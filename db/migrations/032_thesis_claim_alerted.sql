-- Thesis claim alert mark (src/server/thesis/recheckJob.ts): when the claim's current break (contradicted /
-- triggered) was pushed. Set only after a send succeeded; cleared when a recheck moves the claim to supported / clear,
-- so the next break alerts again. Lives on the claim row, so thesis_evidence stays append-only. Apply after 031.
-- Claims already broken when this lands were alerted by the flip-based job before it: they are marked, once, so the
-- first pass after the deploy does not re-send them. Safe to re-run (the backfill runs only when the column is added).

do $$
begin
  if not exists (select 1 from information_schema.columns where table_name = 'thesis_claims' and column_name = 'alerted_at') then
    alter table thesis_claims add column alerted_at timestamptz;
    update thesis_claims set alerted_at = coalesce(checked_at, now()) where status in ('contradicted', 'triggered');
  end if;
end
$$;

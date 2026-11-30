-- Web research on free search quotas (Brave monthly credit, Google Programmable Search daily quota).
-- The worker claims one unit before each call, so Orb.IT stops at the configured cap instead of
-- running into paid usage. When a provider reports its quota is spent early, the period is marked
-- exhausted until it resets. Usage is per instance (keys belong to the instance), not per organisation.

create table public.search_quota_usage (
  provider          text not null check (provider in ('brave', 'google', 'tavily')),
  period            text not null,                 -- e.g. '2026-11' (monthly) or '2026-11-30' (daily)
  quota_limit       int not null check (quota_limit >= 0),
  used              int not null default 0 check (used >= 0),
  resets_at         timestamptz not null,
  exhausted_reason  text,
  updated_at        timestamptz not null default now(),
  primary key (provider, period)
);
alter table public.search_quota_usage enable row level security;
-- No policies: only the worker (service role) and the functions below touch it.

alter table public.web_research_queries drop constraint if exists web_research_queries_status_check;
alter table public.web_research_queries
  add constraint web_research_queries_status_check check (status in ('queued', 'done', 'failed', 'quota_exhausted'));

-- Atomically take one search from the provider's allowance. False when the cap is reached or the
-- provider said its quota is spent for this period.
create or replace function public.claim_search_quota(p_provider text, p_period text, p_limit int, p_resets_at timestamptz)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
  insert into search_quota_usage (provider, period, quota_limit, resets_at)
  values (p_provider, p_period, p_limit, p_resets_at)
  on conflict (provider, period) do update set quota_limit = excluded.quota_limit, resets_at = excluded.resets_at;
  update search_quota_usage set used = used + 1, updated_at = now()
   where provider = p_provider and period = p_period and used < quota_limit and exhausted_reason is null
  returning true into v_ok;
  return coalesce(v_ok, false);
end $$;

-- The provider refused for quota: give back the unit (it was not billed) and close the period.
create or replace function public.mark_search_quota_exhausted(p_provider text, p_period text, p_reason text)
returns void language sql security definer set search_path = public as $$
  update search_quota_usage set exhausted_reason = left(coalesce(p_reason, 'quota exhausted'), 300),
         used = greatest(used - 1, 0), updated_at = now()
   where provider = p_provider and period = p_period;
$$;

-- A call that failed for another reason (network, 5xx) gives its unit back.
create or replace function public.release_search_quota(p_provider text, p_period text)
returns void language sql security definer set search_path = public as $$
  update search_quota_usage set used = greatest(used - 1, 0), updated_at = now()
   where provider = p_provider and period = p_period;
$$;

-- What researchers see before searching: remaining free searches per provider in the current period.
create or replace function public.web_search_status() returns table (
  provider text, period text, quota_limit int, used int, remaining int, resets_at timestamptz, exhausted boolean
) language sql stable security definer set search_path = public as $$
  select distinct on (u.provider) u.provider, u.period, u.quota_limit, u.used,
         case when u.exhausted_reason is not null then 0 else greatest(u.quota_limit - u.used, 0) end,
         u.resets_at, (u.exhausted_reason is not null or u.used >= u.quota_limit)
    from search_quota_usage u
   where u.resets_at > now()
     and exists (select 1 from memberships m where m.user_id = auth.uid())
   order by u.provider, u.resets_at desc
$$;

revoke all on function public.claim_search_quota(text, text, int, timestamptz) from public, anon, authenticated;
revoke all on function public.mark_search_quota_exhausted(text, text, text) from public, anon, authenticated;
revoke all on function public.release_search_quota(text, text) from public, anon, authenticated;
grant execute on function public.claim_search_quota(text, text, int, timestamptz) to service_role;
grant execute on function public.mark_search_quota_exhausted(text, text, text) to service_role;
grant execute on function public.release_search_quota(text, text) to service_role;
grant execute on function public.web_search_status() to authenticated;

-- A note shown with the results, e.g. "Results from Google. Free allowance used up: Brave until 1 Dec."
alter table public.web_research_queries add column if not exists notice text;

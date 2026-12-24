-- Avoid double credit for the same person holding multiple episode roles. Preserve metric dimensions.
create or replace view public.approved_person_metrics with (security_invoker = true) as
with approved as (
  select m.* from public.metric_observations m where m.status = 'approved' and
    (m.metric_type <> 'airtime_ms' or m.airtime_computation_id is null or not exists (
      select 1 from public.metric_observations newer
        join public.airtime_computations nc on nc.id=newer.airtime_computation_id
        join public.airtime_computations oldc on oldc.id=m.airtime_computation_id
      where newer.status='approved' and newer.metric_type='airtime_ms'
        and newer.episode_id=m.episode_id and newer.person_id=m.person_id
        and nc.source_id=oldc.source_id and (newer.approved_at,newer.created_at,newer.id)>(m.approved_at,m.created_at,m.id)
    ))
),
episode_people as (
  select distinct c.episode_id, c.person_id from public.episode_credits c where c.credit_role in ('presenter', 'producer')
),
counts as (
  select episode_id, count(distinct person_id) as n from episode_people group by episode_id
)
select a.id as metric_id, a.org_id, a.episode_id, a.metric_type, a.platform, a.unit, a.currency,
       coalesce(a.person_id, ep.person_id) as person_id,
       case when a.person_id is not null then a.value else a.value / nullif(c.n, 0) end as attributed_value,
       a.value as total_value,
       case when a.person_id is not null then 'Attributed directly'
            else 'Split equally among ' || c.n || ' credited presenters and producers' end as attribution_rule,
       a.evidence_type, a.evidence_url, a.approved_at, a.definition
  from approved a
  left join episode_people ep on a.person_id is null and ep.episode_id = a.episode_id
  left join counts c on c.episode_id = a.episode_id
 where a.person_id is not null or ep.person_id is not null;

create or replace function public.compute_airtime(p_episode uuid) returns int
language plpgsql security definer set search_path = public as $$
declare e episodes; n int := 0; r record; v_comp uuid;
begin
  select * into e from episodes where id = p_episode for update;
  if e.id is null or not has_scope(e.org_id, e.brand_id, e.show_id, array['org_admin', 'brand_editor', 'show_editor', 'producer']::member_role[]) then
    raise exception 'Not permitted' using errcode = '42501';
  end if;
  for r in
    select t.source_id, t.person_id, sum(t.end_ms - t.start_ms)::int as ms, count(*)::int as segs, md5(string_agg(t.idx::text||':'||t.start_ms::text||':'||t.end_ms::text,',' order by t.idx)) fp
      from transcript_segments t join sources s on s.id = t.source_id
     where s.episode_id = e.id and s.kind = 'recording' and s.timestamps_genuine
       and t.person_id is not null and t.start_ms is not null and t.end_ms is not null
     group by t.source_id, t.person_id
  loop
    if exists(select 1 from airtime_computations c join metric_observations m on m.airtime_computation_id=c.id
       where c.episode_id=e.id and c.source_id=r.source_id and c.person_id=r.person_id and m.status in ('pending_approval','approved')
       and (c.transcript_fingerprint=r.fp or (c.transcript_fingerprint is null and c.airtime_ms=r.ms and c.segments=r.segs))) then
      continue;
    end if;
    insert into airtime_computations (org_id, episode_id, source_id, person_id, airtime_ms, segments, transcript_fingerprint, created_by)
    values (e.org_id, e.id, r.source_id, r.person_id, r.ms, r.segs, r.fp, auth.uid()) returning id into v_comp;
    insert into metric_observations (org_id, episode_id, person_id, metric_type, value, unit, platform, evidence_type,
                                     airtime_computation_id, evidence_note, status, entered_by)
    values (e.org_id, e.id, r.person_id, 'airtime_ms', r.ms, 'ms', 'on_air', 'computed_transcript', v_comp,
            'Computed from ' || r.segs || ' attributed transcript segments; confirm the speaker map before approving.',
            'pending_approval', auth.uid());
    n := n + 1;
  end loop;
  perform log_audit(e.org_id, 'metrics.airtime_computed', 'episode', e.id, jsonb_build_object('people', n));
  return n;
end $$;

-- Producer-first planning, before any recording exists.
-- Plan details are scoped to the destination show. Linked library assets remain
-- subject to current source visibility; do not copy quotes into broad-access rows.
create table public.episode_plans (
  episode_id uuid primary key references public.episodes(id) on delete cascade,
  scope text not null check (length(trim(scope)) between 1 and 10000),
  questions text not null default '' check (length(questions) <= 12000),
  rundown text not null default '' check (length(rundown) <= 12000),
  revision int not null default 1 check (revision > 0),
  status text not null default 'draft' check (status in ('draft','in_review','approved')),
  created_by uuid not null,
  updated_at timestamptz not null default now()
);
create table public.episode_plan_refs (
  id uuid primary key default gen_random_uuid(),
  episode_id uuid not null references public.episode_plans(episode_id) on delete cascade,
  source_id uuid references public.sources(id) on delete cascade,
  segment_idx int,
  person_id uuid references public.people(id) on delete cascade,
  created_at timestamptz not null default now(),
  check ((source_id is not null and person_id is null) or (source_id is null and person_id is not null and segment_idx is null)),
  check (segment_idx is null or segment_idx >= 0)
);
create unique index episode_plan_refs_unique on public.episode_plan_refs
  (episode_id, coalesce(source_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(segment_idx, -1), coalesce(person_id, '00000000-0000-0000-0000-000000000000'::uuid));
alter table public.episode_plans enable row level security;
alter table public.episode_plan_refs enable row level security;

create or replace function public.plan_access(p_episode uuid, p_roles member_role[]) returns boolean
language sql stable security definer set search_path = public as $$
 select exists (select 1 from episodes e join shows s on s.id=e.show_id and s.org_id=e.org_id and s.brand_id=e.brand_id
   where e.id=p_episode and not is_commercial_only(e.org_id)
   and has_scope(e.org_id,e.brand_id,e.show_id,p_roles))
$$;
create policy episode_plans_read on public.episode_plans for select to authenticated
 using (public.plan_access(episode_id,public.all_roles()));
create policy episode_plan_refs_read on public.episode_plan_refs for select to authenticated
 using (public.plan_access(episode_id,public.all_roles()) and (source_id is null or public.can_read_source(source_id)));
revoke all on public.episode_plans, public.episode_plan_refs from public, anon, authenticated;
grant select on public.episode_plans,public.episode_plan_refs to authenticated;

-- Validate the hierarchy for all new episode associations, including source upload.
create or replace function public.guard_episode_hierarchy() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if not exists(select 1 from shows s where s.id=new.show_id and s.brand_id=new.brand_id and s.org_id=new.org_id) then
  raise exception 'Episode show, brand and organisation must match' using errcode='23514';
 end if;
 if tg_op='UPDATE' and (new.org_id,new.brand_id,new.show_id) is distinct from (old.org_id,old.brand_id,old.show_id) then
  raise exception 'Episode ownership is immutable' using errcode='23514';
 end if;
 return new;
end $$;
create trigger episodes_hierarchy_guard before insert or update of org_id,brand_id,show_id on public.episodes
 for each row execute function public.guard_episode_hierarchy();
create or replace function public.guard_source_episode() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if new.episode_id is not null and not exists(select 1 from episodes e where e.id=new.episode_id and e.org_id=new.org_id and e.brand_id=new.brand_id and e.show_id=new.show_id) then
  raise exception 'Source and episode must belong to the same show' using errcode='23514';
 end if;
 return new;
end $$;
create trigger sources_episode_guard before insert or update of episode_id,org_id,brand_id,show_id on public.sources
 for each row execute function public.guard_source_episode();

create or replace function public.create_episode_plan(p_show uuid,p_title text,p_air_date date,p_scope text,p_season uuid default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare s shows; v_episode uuid;
begin
 select * into s from shows where id=p_show and archived_at is null;
 if s.id is null or not has_scope(s.org_id,s.brand_id,s.id,work_roles()) or is_commercial_only(s.org_id) then
   raise exception 'Not permitted to plan this show' using errcode='42501';
 end if;
 if coalesce(length(trim(p_title)),0) not between 1 and 300 then raise exception 'Episode title is required (max 300 characters)'; end if;
 insert into episodes(org_id,brand_id,show_id,title,air_date,season_id,created_by)
 values(s.org_id,s.brand_id,s.id,trim(p_title),p_air_date,p_season,auth.uid()) returning id into v_episode;
 insert into episode_plans(episode_id,scope,created_by) values(v_episode,trim(p_scope),auth.uid());
 perform log_audit(s.org_id,'episode_plan.created','episode',v_episode,'{}'::jsonb);
 return v_episode;
end $$;

-- A single optimistic-concurrency save; all edits withdraw the prior sign-off.
create or replace function public.save_episode_plan(p_episode uuid,p_revision int,p_title text,p_air_date date,p_scope text,p_questions text,p_rundown text)
returns int language plpgsql security definer set search_path=public as $$
declare e episodes; v_revision int;
begin
 if not plan_access(p_episode,work_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 if coalesce(length(trim(p_title)),0) not between 1 and 300 then raise exception 'Episode title is required'; end if;
 select * into e from episodes where id=p_episode;
 update episode_plans set scope=trim(p_scope),questions=coalesce(p_questions,''),rundown=coalesce(p_rundown,''),revision=revision+1,
   status='draft',updated_at=now() where episode_id=p_episode and revision=p_revision returning revision into v_revision;
 if v_revision is null then raise exception 'Plan changed; reload before editing' using errcode='40001'; end if;
 update episodes set title=trim(p_title),air_date=p_air_date where id=p_episode;
 perform log_audit(e.org_id,'episode_plan.saved','episode',p_episode,jsonb_build_object('revision',v_revision));
 return v_revision;
end $$;

create or replace function public.set_episode_plan_ref(p_episode uuid,p_source uuid default null,p_segment int default null,p_person uuid default null,p_remove boolean default false)
returns void language plpgsql security definer set search_path=public as $$
declare e episodes; n int; p episode_plans;
begin
 if not plan_access(p_episode,work_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 select * into p from episode_plans where episode_id=p_episode for update;
 if p.episode_id is null then raise exception 'Plan missing'; end if;
 select * into e from episodes where id=p_episode;
 if (p_source is null)=(p_person is null) or (p_person is not null and p_segment is not null) then raise exception 'Select one resource'; end if;
 if p_source is not null and not exists(select 1 from sources s where s.id=p_source and s.org_id=e.org_id and can_read_source(s.id)
     and s.status in ('ready','needs_attention') and (p_segment is null or exists(select 1 from transcript_segments t where t.source_id=s.id and t.idx=p_segment and t.org_id=e.org_id))) then
  raise exception 'Resource not accessible' using errcode='42501';
 end if;
 if p_person is not null and not exists(select 1 from people x where x.id=p_person and x.org_id=e.org_id and x.anonymised_at is null) then
  raise exception 'Person not accessible' using errcode='42501';
 end if;
 if p_remove then
  delete from episode_plan_refs where episode_id=p_episode and source_id is not distinct from p_source and segment_idx is not distinct from p_segment and person_id is not distinct from p_person;
 else
  insert into episode_plan_refs(episode_id,source_id,segment_idx,person_id) values(p_episode,p_source,p_segment,p_person) on conflict do nothing;
 end if;
 get diagnostics n=row_count;
 if n>0 then
   update episode_plans set revision=revision+1,status='draft',updated_at=now() where episode_id=p_episode;
   perform log_audit(e.org_id,case when p_remove then 'episode_plan.reference_removed' else 'episode_plan.reference_added' end,'episode',p_episode,'{}'::jsonb);
 end if;
end $$;

create or replace function public.review_episode_plan(p_episode uuid,p_revision int,p_action text)
returns void language plpgsql security definer set search_path=public as $$
declare e episodes; p episode_plans; v_status text;
begin
 if not plan_access(p_episode,work_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 select * into e from episodes where id=p_episode;
 select * into p from episode_plans where episode_id=p_episode for update;
 if p.episode_id is null or p.revision<>p_revision then raise exception 'Plan changed; reload' using errcode='40001'; end if;
 if p_action='submit' and p.status='draft' then v_status:='in_review';
 elsif p_action in ('approve','return') and p.status='in_review' and plan_access(p_episode,editor_roles()) then
   v_status:=case when p_action='approve' then 'approved' else 'draft' end;
 else raise exception 'Not permitted for this plan or state' using errcode='42501'; end if;
 update episode_plans set status=v_status,updated_at=now() where episode_id=p_episode;
 perform log_audit(e.org_id,'episode_plan.'||p_action,'episode',p_episode,jsonb_build_object('revision',p.revision));
end $$;

-- Store web queries against a plan; outside material stays labelled and unverified.
alter table public.web_research_queries add column plan_episode_id uuid references public.episode_plans(episode_id) on delete cascade;
create index web_research_plan_idx on public.web_research_queries(plan_episode_id);
drop policy wrq_select on public.web_research_queries;
create policy wrq_select on public.web_research_queries for select to authenticated using
 (case when plan_episode_id is not null then public.plan_access(plan_episode_id,public.all_roles())
       else public.can_see_research(org_id,brief_id) end);
drop policy findings_select on public.external_findings;
create policy findings_select on public.external_findings for select to authenticated using
 (exists(select 1 from public.web_research_queries q where q.id=query_id));
create or replace function public.request_plan_research(p_episode uuid,p_query text)
returns uuid language plpgsql security definer set search_path=public as $$
declare e episodes; v_q uuid;
begin
 if not plan_access(p_episode,work_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 perform 1 from episode_plans where episode_id=p_episode for update;
 if not found then raise exception 'Plan missing'; end if;
 select * into e from episodes where id=p_episode;
 insert into web_research_queries(org_id,query_text,context_type,context_id,plan_episode_id,created_by)
 values(e.org_id,trim(p_query),'topic',p_episode,p_episode,auth.uid()) returning id into v_q;
 insert into jobs(org_id,kind,payload,idempotency_key,created_by)
 values(e.org_id,'web_research',jsonb_build_object('query_id',v_q),'web:'||v_q,auth.uid());
 perform log_audit(e.org_id,'episode_plan.research_requested','episode',p_episode,'{}'::jsonb);
 return v_q;
end $$;
-- Prevent the existing brief finding review RPC from changing plan findings or exporting them to a brief.
create or replace function public.guard_plan_finding() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if exists(select 1 from web_research_queries q where q.id=new.query_id and q.plan_episode_id is not null)
    and (new.used_on_brief_id is not null or new.status <> 'retrieved') then
  raise exception 'Plan research is a candidate reference only; review it in the episode plan' using errcode='42501';
 end if;
 return new;
end $$;
create trigger plan_findings_guard before insert or update on public.external_findings
 for each row execute function public.guard_plan_finding();

revoke execute on function public.plan_access(uuid,member_role[]) from public,anon;
revoke execute on function public.create_episode_plan(uuid,text,date,text,uuid), public.save_episode_plan(uuid,int,text,date,text,text,text),public.set_episode_plan_ref(uuid,uuid,int,uuid,boolean),public.review_episode_plan(uuid,int,text),public.request_plan_research(uuid,text) from public,anon;
grant execute on function public.plan_access(uuid,member_role[]),public.create_episode_plan(uuid,text,date,text,uuid),public.save_episode_plan(uuid,int,text,date,text,text,text),public.set_episode_plan_ref(uuid,uuid,int,uuid,boolean),public.review_episode_plan(uuid,int,text),public.request_plan_research(uuid,text) to authenticated;

-- A direct episode edit must not silently change the signed-off planning fields.
create or replace function public.guard_planned_episode_fields() returns trigger language plpgsql set search_path=public as $$
begin
 if not is_privileged() and exists(select 1 from episode_plans where episode_id=old.id)
    and (new.title,new.air_date,new.season_id) is distinct from (old.title,old.air_date,old.season_id) then
   raise exception 'Use the episode planning workspace to edit the plan' using errcode='42501';
 end if;
 return new;
end $$;
create trigger planned_episode_fields_guard before update of title,air_date,season_id on public.episodes
 for each row execute function public.guard_planned_episode_fields();

-- Suggested archive and guest candidates from stored scope, without transmitting
-- the draft to an external AI. Lexical relevance is explicit (not embeddings).
create or replace function public.suggest_plan_archive(p_episode uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare e episodes; p episode_plans; v_query text; v_hits jsonb; v_people jsonb;
begin
 if not plan_access(p_episode,all_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 select * into e from episodes where id=p_episode;
 select * into p from episode_plans where episode_id=p_episode;
 if p.episode_id is null then raise exception 'Plan missing'; end if;
 -- Extract non-stopword lexemes and OR them; cap query size. Exact quoted passages
 -- still come through the caller-filtered recall function.
 select string_agg(term,' OR ') into v_query from
 (select w as term from unnest(tsvector_to_array(to_tsvector('english',p.scope))) w
  where length(w)>=3 and w ~ '^[[:alnum:]]+$' order by length(w) desc,w limit 12) words;
 if v_query is null then return jsonb_build_object('passages','[]'::jsonb,'people','[]'::jsonb); end if;
 select coalesce(jsonb_agg(to_jsonb(r)), '[]') into v_hits from recall_search(e.org_id,v_query,null,null,null,null,25) r;
 select coalesce(jsonb_agg(to_jsonb(x)),'[]') into v_people from (
  select pe.id,pe.display_name,pe.title,pe.affiliation,ts_rank(to_tsvector('english',concat_ws(' ',pe.display_name,pe.title,pe.affiliation,array_to_string(pe.expertise_tags,' '))),websearch_to_tsquery('english',v_query)) as rank
    from people pe where pe.org_id=e.org_id and pe.anonymised_at is null
    and to_tsvector('english',concat_ws(' ',pe.display_name,pe.title,pe.affiliation,array_to_string(pe.expertise_tags,' '))) @@ websearch_to_tsquery('english',v_query)
   order by rank desc,pe.display_name limit 12
 ) x;
 return jsonb_build_object('passages',v_hits,'people',v_people);
end $$;
revoke execute on function public.suggest_plan_archive(uuid) from public,anon;
grant execute on function public.suggest_plan_archive(uuid) to authenticated;

-- Existing prep sheet snapshots can contain restricted quotes. Re-check each
-- embedded source on reads, including both sides of a possible tension.
create or replace function public.prep_content_visible(p_content jsonb) returns boolean
language sql stable security definer set search_path=public as $$
 select not exists (
   select 1 from (
     select q->>'source_id' sid from jsonb_array_elements(coalesce(p_content->'quotes','[]')) q
     union all select q->>'source_id' from jsonb_array_elements(coalesce(p_content->'open_promises','[]')) q
     union all select c->>'source_id' from jsonb_array_elements(coalesce(p_content->'possible_tensions','[]')) f,
       jsonb_array_elements(coalesce(f->'citations','[]')) c
   ) src where sid is null or not can_read_source(sid::uuid)
 )
$$;
drop policy prep_select on public.guest_prep_sheets;
create policy prep_select on public.guest_prep_sheets for select to authenticated using
 (public.is_member(org_id) and not public.is_commercial_only(org_id)
  and (episode_id is null or public.plan_access(episode_id,public.all_roles()))
  and public.prep_content_visible(content));
revoke execute on function public.prep_content_visible(jsonb) from public,anon;
grant execute on function public.prep_content_visible(jsonb) to authenticated;

-- Ground follow-up prompts in the accepted earlier post-show reports and tracked
-- promises. Never declare an allegation true or reuse a stale transcript quote.
create or replace function public.plan_followups(p_episode uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare e episodes; v_sources uuid[]; v_people uuid[]; v_questions jsonb; v_promises jsonb; matches jsonb;
begin
 if not plan_access(p_episode,all_roles()) then raise exception 'Not permitted' using errcode='42501'; end if;
 select * into e from episodes where id=p_episode;
 matches:=suggest_plan_archive(p_episode);
 select array_agg(distinct sid) into v_sources from (
   select (x->>'source_id')::uuid sid from jsonb_array_elements(matches->'passages') x
   union select source_id from episode_plan_refs where episode_id=p_episode and source_id is not null and can_read_source(source_id)
 ) a;
 select array_agg(distinct pid) into v_people from (
   select (x->>'person_id')::uuid pid from jsonb_array_elements(matches->'passages') x where x->>'person_id' is not null
   union select person_id from episode_plan_refs where episode_id=p_episode and person_id is not null
 ) a;
 select coalesce(jsonb_agg(to_jsonb(z)),'[]') into v_questions from (
   select r.source_id,s.title as source_title,(x->>'segment_start')::int as segment_idx,
          x->>'question' as question,x->>'quote' as quote
   from (select distinct on(source_id) * from post_show_reports where org_id=e.org_id and source_id=any(v_sources)
     and status='accepted' and can_read_source(source_id) order by source_id,created_at desc) r
   join sources s on s.id=r.source_id and s.org_id=e.org_id
   cross join lateral jsonb_array_elements(coalesce(r.body->'unanswered_questions','[]')) x
   where coalesce(x->>'quote','')<>'' and normalise_text(x->>'quote')=normalise_text(segment_range_text(r.source_id,(x->>'segment_start')::int,(x->>'segment_end')::int))
   limit 15
 ) z;
 select coalesce(jsonb_agg(to_jsonb(z)),'[]') into v_promises from (
   select p.id,p.source_id,p.segment_start as segment_idx,p.verbatim_text as quote,p.due_on,p.status,p.start_ms,p.end_ms,
          pe.display_name as person_name,s.title as source_title
   from promises p join sources s on s.id=p.source_id and s.org_id=e.org_id left join people pe on pe.id=p.person_id and pe.org_id=e.org_id
   where p.org_id=e.org_id and p.status in ('confirmed','nudge_sent') and can_read_source(p.source_id)
     and (p.source_id=any(v_sources) or p.person_id=any(v_people))
   order by p.due_on nulls last limit 15
 ) z;
 return jsonb_build_object('questions',v_questions,'promises',v_promises);
end $$;
revoke execute on function public.plan_followups(uuid) from public,anon;
grant execute on function public.plan_followups(uuid) to authenticated;

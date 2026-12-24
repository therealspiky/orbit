-- Optional genuine local-model embeddings. Use an exact, permission-filtered
-- cosine ranking for pilot-scale archives; no claim of production ANN scale.
alter type public.job_kind add value if not exists 'semantic_index';
alter type public.job_kind add value if not exists 'semantic_query';

create table public.segment_embeddings (
 org_id uuid not null references public.organisations(id) on delete cascade,
 source_id uuid not null,
 segment_idx int not null,
 text_hash text not null,
 model text not null,
 embedding real[] not null check (cardinality(embedding) between 2 and 4096),
 primary key(source_id,segment_idx,model),
 foreign key(source_id,segment_idx) references public.transcript_segments(source_id,idx) on delete cascade
);
create index segment_embeddings_org_model on public.segment_embeddings(org_id,model);
alter table public.segment_embeddings enable row level security;
revoke all on public.segment_embeddings from public,authenticated,anon;
grant select,insert,update,delete on public.segment_embeddings to service_role;

create table public.semantic_queries (
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null references public.organisations(id) on delete cascade,
 created_by uuid not null,
 query_text text not null check(length(trim(query_text)) between 3 and 600),
 model text,
 embedding real[] check (embedding is null or cardinality(embedding) between 2 and 4096),
 job_id uuid references public.jobs(id) on delete set null,
 created_at timestamptz not null default now()
);
alter table public.semantic_queries enable row level security;
create policy semantic_queries_select on public.semantic_queries for select to authenticated
 using (created_by=auth.uid() and is_member(org_id) and not is_commercial_only(org_id));
revoke all on public.semantic_queries from public,authenticated,anon;
grant select(id,org_id,created_by,query_text,model,job_id,created_at) on public.semantic_queries to authenticated;
grant select,insert,update,delete on public.semantic_queries to service_role;

create or replace function public.request_semantic_index(p_source uuid) returns uuid
language plpgsql security definer set search_path=public as $$
declare s sources; v_id uuid;
begin
 select * into s from sources where id=p_source for update;
 if s.id is null or not can_edit_source(s.id) or is_commercial_only(s.org_id) then raise exception 'Not permitted' using errcode='42501'; end if;
 if s.status not in ('ready','needs_attention') then raise exception 'Transcript is not ready'; end if;
 select id into v_id from jobs where org_id=s.org_id and kind::text='semantic_index' and payload->>'source_id'=s.id::text and status in ('queued','running') limit 1;
 if v_id is not null then return v_id; end if;
 insert into jobs(org_id,kind,payload,idempotency_key,created_by)
 values(s.org_id,'semantic_index',jsonb_build_object('source_id',s.id),'semantic-index:'||gen_random_uuid(),auth.uid()) returning id into v_id;
 return v_id;
end $$;

create or replace function public.request_semantic_query(p_org uuid,p_query text) returns uuid
language plpgsql security definer set search_path=public as $$
declare v_id uuid; v_job uuid;
begin
 if not is_member(p_org) or is_commercial_only(p_org) then raise exception 'Not permitted' using errcode='42501'; end if;
 -- Limit concurrent requests from a single caller; no paid provider.
 perform pg_advisory_xact_lock(hashtext(p_org::text||auth.uid()::text));
 if exists(select 1 from semantic_queries q join jobs j on j.id=q.job_id where q.org_id=p_org and q.created_by=auth.uid() and j.status in ('queued','running')) then
   raise exception 'Wait for your current meaning search to finish';
 end if;
 insert into semantic_queries(org_id,created_by,query_text) values(p_org,auth.uid(),trim(p_query)) returning id into v_id;
 insert into jobs(org_id,kind,payload,idempotency_key,created_by) values(p_org,'semantic_query',jsonb_build_object('query_id',v_id),'semantic-query:'||v_id,auth.uid()) returning id into v_job;
 update semantic_queries set job_id=v_job where id=v_id;
 return v_id;
end $$;
-- Return only the user's still-visible source passages. Embeddings are never returned.
create or replace function public.semantic_recall_results(p_query uuid,p_limit int default 30)
returns table(source_id uuid,segment_idx int,quote text,start_ms int,end_ms int,speaker text,person_id uuid,person_name text,
 source_title text,show_id uuid,show_name text,brand_name text,aired_on date,rank real)
language sql stable security definer set search_path=public as $$
 with q as materialized (select sq.* from semantic_queries sq join jobs j on j.id=sq.job_id
   where sq.id=p_query and sq.created_by=auth.uid() and is_member(sq.org_id) and not is_commercial_only(sq.org_id)
     and sq.embedding is not null and j.status='succeeded'),
 visible as materialized (
   select t.source_id,t.idx,t.text,t.start_ms,t.end_ms,t.speaker,t.person_id,s.title,s.show_id,s.brand_id,s.episode_id,
     em.embedding v,q.embedding qv
   from q join segment_embeddings em on em.org_id=q.org_id and em.model=q.model and cardinality(em.embedding)=cardinality(q.embedding)
   join transcript_segments t on t.source_id=em.source_id and t.idx=em.segment_idx and t.org_id=q.org_id and md5(t.text)=em.text_hash
   join sources s on s.id=t.source_id and s.org_id=q.org_id and source_visible(s.org_id,s.brand_id,s.show_id,s.share_scope)
   where s.status in ('ready','needs_attention')
 )
 select v.source_id,v.idx,v.text,v.start_ms,v.end_ms,v.speaker,v.person_id,pe.display_name,v.title,v.show_id,sh.name,br.name,ep.air_date,
   score.similarity::real
 from visible v
 cross join lateral (select sum(a::double precision*b::double precision) / nullif(sqrt(sum(a::double precision*a::double precision)*sum(b::double precision*b::double precision)),0) similarity
   from unnest(v.v,v.qv) u(a,b)) score
 left join people pe on pe.id=v.person_id
 left join shows sh on sh.id=v.show_id left join brands br on br.id=v.brand_id left join episodes ep on ep.id=v.episode_id
 where score.similarity is not null
 order by score.similarity desc,v.source_id,v.idx limit greatest(1,least(coalesce(p_limit,30),100))
$$;

-- Hide new jobs from other people even within one media group.
drop policy jobs_select on public.jobs;
create policy jobs_select on public.jobs for select to authenticated using
 (is_member(org_id) and not is_commercial_only(org_id)
  and (kind::text not in ('semantic_index','semantic_query') or created_by=auth.uid()));
revoke execute on function public.request_semantic_index(uuid),public.request_semantic_query(uuid,text),public.semantic_recall_results(uuid,int) from public,anon;
grant execute on function public.request_semantic_index(uuid),public.request_semantic_query(uuid,text),public.semantic_recall_results(uuid,int) to authenticated;

create or replace function public.enqueue_job(
  p_org uuid, p_kind public.job_kind, p_payload jsonb, p_idempotency_key text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_source uuid; v_show uuid; v_map uuid; s sources; sh shows;
begin
  if not is_member(p_org) then raise exception 'Not a member' using errcode = '42501'; end if;
  v_source := nullif(p_payload->>'source_id', '')::uuid;
  if v_source is not null then
    select * into s from sources where id = v_source and org_id = p_org;
    if s.id is null or not can_read_source(s.id) then
      raise exception 'Source not available to you' using errcode = '42501';
    end if;
  end if;

  if p_kind::text = 'youtube_connect' then
    raise exception 'Use the channel connection flow' using errcode = '42501';
  elsif p_kind::text in ('transcribe', 'analyse', 'youtube_import') then
    if s.id is null or not can_edit_source(s.id) then
      raise exception 'Not permitted to process this source' using errcode = '42501';
    end if;
    if p_kind::text = 'transcribe' and s.kind = 'recording' then perform require_module('recording_transcription'); end if;
    if p_kind::text = 'youtube_import' then perform require_module('youtube'); end if;
  elsif p_kind::text = 'map_episode' then
    perform require_module('episode_map');
    if s.id is null then raise exception 'map_episode needs source_id'; end if;
    if not exists (select 1 from memberships m where m.org_id = p_org and m.user_id = auth.uid()
                   and m.role = any(work_roles())) then
      raise exception 'Not permitted to map this source' using errcode = '42501';
    end if;
  elsif p_kind::text = 'generate_briefs' then
    if s.id is null then raise exception 'generate_briefs needs source_id'; end if;
    v_map := nullif(p_payload->>'episode_map_id', '')::uuid;
    if v_map is not null then
      perform require_module('episode_map');
      if not exists (select 1 from episode_maps where id = v_map and source_id = s.id) then
        raise exception 'Episode map does not belong to this source';
      end if;
      if coalesce(p_payload->>'conversation_key', '') = '' then
        raise exception 'Choose which conversation to develop';
      end if;
    end if;
    if jsonb_typeof(p_payload->'show_ids') <> 'array' or jsonb_array_length(p_payload->'show_ids') = 0 then
      raise exception 'Choose at least one destination show';
    end if;
    for v_show in select (jsonb_array_elements_text(p_payload->'show_ids'))::uuid loop
      select * into sh from shows where id = v_show and org_id = p_org and archived_at is null;
      if sh.id is null then raise exception 'Show % not found', v_show; end if;
      if not has_scope(p_org, sh.brand_id, sh.id, work_roles()) then
        raise exception 'Not permitted to create briefs for %', sh.name using errcode = '42501';
      end if;
      if sh.current_profile_version_id is null then
        raise exception '% has no approved show profile yet', sh.name;
      end if;
      if not (s.share_scope = 'organisation'
              or (s.share_scope = 'brand' and s.brand_id = sh.brand_id)
              or (s.share_scope = 'show' and (s.show_id = sh.id or (s.show_id is null and s.brand_id = sh.brand_id)))) then
        raise exception 'Source sharing scope does not allow use for %', sh.name using errcode = '42501';
      end if;
    end loop;
  else
    raise exception 'Use the dedicated workflow function for this job kind' using errcode='42501';
  end if;

  insert into jobs (org_id, kind, payload, idempotency_key, created_by)
  values (p_org, p_kind, coalesce(p_payload, '{}'::jsonb), p_idempotency_key, auth.uid())
  on conflict (org_id, idempotency_key) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from jobs where org_id = p_org and idempotency_key = p_idempotency_key;
  else
    perform log_audit(p_org, 'job.enqueued', 'job', v_id, jsonb_build_object('kind', p_kind, 'payload', p_payload));
  end if;
  return v_id;
end $$;

-- Export the exact approved version, never unsaved client state. Artwork inputs
-- come from verified evidence and the approved brief, not arbitrary draft copy.
create or replace function public.export_brief_assets(p_brief uuid,p_expected_version uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare b briefs; pkg jsonb; cards jsonb; heads jsonb; bname text; shname text;
begin
 select * into b from briefs where id=p_brief for update;
 if b.id is null or not can_work_brief(b.id) or is_commercial_only(b.org_id) then raise exception 'Not permitted' using errcode='42501'; end if;
 if b.current_version_id is distinct from p_expected_version or p_expected_version is null then raise exception 'Brief version changed; reload before export' using errcode='40001'; end if;
 -- Existing DB owner/editor approval, G4, G8, credit locking and audit all run.
 pkg:=export_brief_package(p_brief);
 select name into bname from brands where id=b.brand_id and org_id=b.org_id;
 select name into shname from shows where id=b.show_id and org_id=b.org_id;
 select coalesce(jsonb_agg(to_jsonb(q)),'[]') into cards from (
   select ev.ref_key,ev.quote,ev.start_ms,ev.end_ms,s.title as source_title,sh.name as source_show,br.name as source_brand,
     ep.air_date as aired_on,pe.display_name as speaker
   from evidence ev join sources s on s.id=ev.source_id and s.org_id=b.org_id
     left join shows sh on sh.id=s.show_id left join brands br on br.id=s.brand_id left join episodes ep on ep.id=s.episode_id
     join lateral (select min(t.person_id::text)::uuid as person_id from transcript_segments t
       where t.source_id=s.id and t.org_id=b.org_id and t.idx between ev.segment_start and ev.segment_end
       having count(*)=count(t.person_id) and count(distinct t.person_id)=1) mapped on true
     join people pe on pe.id=mapped.person_id and pe.org_id=b.org_id and pe.anonymised_at is null
   where ev.brief_version_id=b.current_version_id and ev.org_id=b.org_id and ev.verification='verified'
     and ev.quote is not null and length(ev.quote) between 1 and 240
     and ev.kind='source_statement' and s.rights_status in ('owned','licensed') and can_read_source(s.id)
     and not has_flag_language(b.org_id,ev.quote) and not has_flag_language(b.org_id,pe.display_name)
     and position(normalise_text(ev.quote) in normalise_text(segment_range_text(s.id,ev.segment_start,ev.segment_end)))>0
   order by ev.ref_key limit 6
 ) q;
 select coalesce(jsonb_agg(to_jsonb(q)),'[]') into heads from (
   select a->>'hook' as headline from brief_versions v,jsonb_array_elements(coalesce(v.content->'social_package','[]')) a
     where v.id=b.current_version_id and a->>'asset_type' in ('thumbnail','teaser','debate_highlight')
       and length(trim(a->>'hook')) between 1 and 140 and not has_flag_language(b.org_id,a->>'hook') limit 6
 ) q;
 return pkg || jsonb_build_object('quote_cards',cards,'thumbnail_titles',heads,'brand_name',bname,'show_name',shname,
   'approved_content',(select v.content from brief_versions v where v.id=b.current_version_id));
end $$;
revoke execute on function public.export_brief_assets(uuid,uuid) from public,anon;
grant execute on function public.export_brief_assets(uuid,uuid) to authenticated;

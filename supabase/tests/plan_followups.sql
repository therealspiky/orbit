\set ON_ERROR_STOP 1
do $$
declare ep uuid; src uuid; grp uuid; q jsonb; quote text;
begin
 select v into ep from t_ids where k='planning_episode'; select v into src from t_ids where k='src_shared';select v into grp from t_ids where k='org';
 select text into quote from transcript_segments where source_id=src and idx=3;
 insert into post_show_reports(org_id,source_id,transcript_fingerprint,body,status)
 values(grp,src,'planning-test',jsonb_build_object('unanswered_questions',jsonb_build_array(jsonb_build_object('question','What changed since the interview?','quote',quote,'segment_start',3,'segment_end',3))), 'accepted');
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
 execute 'set local role authenticated';
 q:=public.plan_followups(ep);
 execute 'reset role';
 perform pg_temp.ok(jsonb_array_length(q->'questions')=1,'accepted source report supplies a relevant follow-up');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000d',format('select public.plan_followups(%L)',ep)),'follow-ups deny cross-tenant query');
 update transcript_segments set text=text||' correction' where source_id=src and idx=3;
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
 execute 'set local role authenticated';
 q:=public.plan_followups(ep);
 execute 'reset role';
 perform pg_temp.ok(jsonb_array_length(q->'questions')=0,'stale report quote cannot suggest follow-up after correction');
 -- restore fixture for later independent export tests
 update transcript_segments set text=quote where source_id=src and idx=3;
end $$;

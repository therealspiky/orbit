-- Producer-first workflow and cross-tenant isolation (runs after handoff fixtures).
\set ON_ERROR_STOP 1
do $$
declare ep uuid; rev int; q uuid; subj uuid;
begin
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
 execute 'set local role authenticated';
 ep:=public.create_episode_plan((select v from t_ids where k='hitz_morning'),'Road follow-up',current_date,'Explore flooding; verify earlier commitments');
 execute 'reset role';
 insert into t_ids values('planning_episode',ep);
 perform pg_temp.ok((select status='draft' and revision=1 from episode_plans where episode_id=ep),'producer creates a plan without a source');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.create_episode_plan(%L,%L,null,%L)',(select v from t_ids where k='tys'),'Wrong show','No')),'show scope prevents creating plan elsewhere');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000d',format('select * from episode_plans where episode_id=%L',ep))=0,'other tenant cannot see plan');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000e',format('select * from episode_plans where episode_id=%L',ep))=0,'commercial cannot see planning');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('update episode_plans set status=%L where episode_id=%L','approved',ep)),'direct plan state update denied');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.save_episode_plan(%L,1,%L,null,%L,%L,%L)',ep,'Road follow-up','Verify the road condition','Who owns the road?','Interview then listeners')),'producer can save a scoped draft');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.save_episode_plan(%L,1,%L,null,%L,%L,%L)',ep,'Stale','Stale','Stale','Stale')),'stale save denied');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,%L,3)',ep,(select v from t_ids where k='src_shared'))),'producer links an exact shared archive passage');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,%L,999)',ep,(select v from t_ids where k='src_shared'))),'fabricated passage index denied');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,%L,0)',ep,'88888888-8888-8888-8888-888888888888')),'cross-tenant resource denied');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,null,null,%L)',ep,(select v from t_ids where k='guest'))),'existing person added as candidate');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,null,null,%L)',ep,(select v from t_ids where k='guest'))),'duplicate reference is idempotent');
 perform pg_temp.ok((select count(*)=2 from episode_plan_refs where episode_id=ep),'two references, no duplicates');
 select revision into rev from episode_plans where episode_id=ep;
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.review_episode_plan(%L,%s,%L)',ep,rev,'submit')),'producer submits revision');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.review_episode_plan(%L,%s,%L)',ep,rev,'approve')),'producer cannot approve plan');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000c',format('select public.review_episode_plan(%L,%s,%L)',ep,rev,'approve')),'show editor approves plan');
 perform pg_temp.ok((select status='approved' from episode_plans where episode_id=ep),'plan approved');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.set_episode_plan_ref(%L,null,null,%L,true)',ep,(select v from t_ids where k='guest'))),'producer can remove candidate');
 perform pg_temp.ok((select status='draft' and revision=rev+1 from episode_plans where episode_id=ep),'changed references invalidate approval');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.request_plan_research(%L,%L)',ep,'Accra road budget')),'producer queues scoped external research');
 select id into q from web_research_queries where plan_episode_id=ep;
 perform pg_temp.ok(q is not null,'plan query is scoped to destination episode');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000d',format('select * from web_research_queries where id=%L',q))=0,'other tenant cannot read web research');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000e',format('select * from web_research_queries where id=%L',q))=0,'commercial cannot read web research');
 insert into external_findings(org_id,query_id,url,title,publisher,excerpt) values((select v from t_ids where k='org'),q,'https://example.com','Sample','Example','Synthetic result') returning id into subj;
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000c',format('select * from external_findings where id=%L',subj))=1,'editor sees plan-bound research lead');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000c',format('select public.review_finding(%L,%L,null)',subj,'rejected')),'brief review cannot alter plan research');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('update episodes set title=%L where id=%L','Bypass',ep)),'direct episode title change cannot bypass planning signoff');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.suggest_plan_archive(%L)',ep)),'scope recommendations run for authorized producer');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000d',format('select public.suggest_plan_archive(%L)',ep)),'scope recommendations denied outside tenant');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000a',format('select public.set_episode_plan_ref(%L,%L,0)',ep,(select v from t_ids where k='src_restricted'))),'admin can reference restricted resource');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000b',format('select * from episode_plan_refs where episode_id=%L and source_id=%L',ep,(select v from t_ids where k='src_restricted')))=0,'linked source never expands its visibility');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('insert into sources(org_id,brand_id,show_id,episode_id,kind,title) values(%L,%L,%L,%L,%L,%L)',(select v from t_ids where k='org'),(select v from t_ids where k='hitz'),(select v from t_ids where k='hitz_morning'),'88888888-8888-8888-8888-888888888888','transcript','Wrong episode')),'mismatched source episode denied');
 perform pg_temp.ok(not pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('insert into sources(org_id,brand_id,show_id,episode_id,kind,title) values(%L,%L,%L,%L,%L,%L)',(select v from t_ids where k='org'),(select v from t_ids where k='hitz'),(select v from t_ids where k='hitz_morning'),ep,'transcript','Recorded episode')),'recording attached to correct plan');
end $$;

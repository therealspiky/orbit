\set ON_ERROR_STOP 1
do $$
declare v_org uuid; v_src uuid; v_restricted uuid; q uuid; j uuid;
begin
 select v into v_org from t_ids where k='org';
 select v into v_src from t_ids where k='src_shared';
 select v into v_restricted from t_ids where k='src_restricted';
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000e',format('select public.request_semantic_query(%L,%L)',v_org,'roads')),'sales cannot request semantic recall');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000d',format('select public.request_semantic_query(%L,%L)',v_org,'roads')),'other tenant cannot request semantic recall');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.request_semantic_index(%L)',v_restricted)),'producer cannot index restricted source');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.enqueue_job(%L,%L,%L,%L)',v_org,'semantic_index',jsonb_build_object('source_id',v_restricted),'forged')),'generic job path denies semantic index');
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
 execute 'set local role authenticated';
 q:=public.request_semantic_query(v_org,'a road needs repair');
 execute 'reset role';
 select job_id into j from semantic_queries where id=q;
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.request_semantic_query(%L,%L)',v_org,'another search')),'concurrent search bounded per user');
 -- Synthetic vectors represent a model response, not a real semantic quality benchmark.
 insert into segment_embeddings(org_id,source_id,segment_idx,text_hash,model,embedding)
 select org_id,source_id,idx,md5(text),'synthetic',case when idx=2 then array[1,0]::real[] else array[0,1]::real[] end
 from transcript_segments where source_id=v_src and idx in (1,2);
 insert into segment_embeddings(org_id,source_id,segment_idx,text_hash,model,embedding)
 select org_id,source_id,idx,md5(text),'synthetic',array[1,0]::real[] from transcript_segments
 where (source_id=v_restricted and idx=0) or source_id='88888888-8888-8888-8888-888888888888';
 update semantic_queries set model='synthetic',embedding=array[1,0]::real[] where id=q;
 update jobs set status='succeeded' where id=j;
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000b',format('select * from public.semantic_recall_results(%L) where source_id=%L and segment_idx=2 and rank=1',q,v_src))=1,'cosine ranks relevant and visible exact passage');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000b',format('select * from public.semantic_recall_results(%L)',q))=2,'only visible tenant passages returned');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000a',format('select * from public.semantic_recall_results(%L)',q))=0,'query results private to requester');
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000d',format('select * from public.semantic_recall_results(%L)',q))=0,'query results denied outside tenant');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b','select embedding from segment_embeddings'),'raw archive embeddings are not client-readable');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b','select embedding from semantic_queries'),'raw query embeddings not client-readable');
 update transcript_segments set text=text||' corrected' where source_id=v_src and idx=2;
 perform pg_temp.ok(pg_temp.count_as('00000000-0000-0000-0000-00000000000b',format('select * from public.semantic_recall_results(%L)',q))=1,'stale vector excluded when transcript changes');
end $$;

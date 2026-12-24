import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Citation } from './Citation';
import { ErrorNote, Spinner } from './ui';
import { check, supabase } from '../lib/supabase';
import { useOrg } from '../lib/org';
import type { RecallHit } from '../lib/spec';

interface SearchJob {id:string;status:string;message:string|null;error:string|null;progress:number}
export function SemanticRecallPanel({initialQuery="",onReference,referenceDisabled=false}:{initialQuery?:string;onReference?:(hit:RecallHit)=>void;referenceDisabled?:boolean}={}){
 const {org}=useOrg();
 const [query,setQuery]=useState(initialQuery.slice(0,600));
 const [requestId,setRequestId]=useState<string|null>(null);
 const run=useMutation({mutationFn:async()=>check(await supabase.rpc('request_semantic_query',{p_org:org!.id,p_query:query.trim()})) as string,onSuccess:setRequestId});
 const request=useQuery({queryKey:['semantic-request',org?.id,requestId],enabled:!!requestId,queryFn:async()=>check(await supabase.from('semantic_queries').select('id,job_id,query_text,model').eq('id',requestId!).single()) as {id:string;job_id:string;query_text:string;model:string|null},refetchInterval:3000});
 const job=useQuery({queryKey:['semantic-job',org?.id,request.data?.job_id],enabled:!!request.data?.job_id,queryFn:async()=>check(await supabase.from('jobs').select('id,status,message,error,progress').eq('id',request.data!.job_id).single()) as SearchJob,refetchInterval:q=>['succeeded','failed','cancelled'].includes(q.state.data?.status??'')?false:3000});
 const hits=useQuery({queryKey:['semantic-results',org?.id,requestId],enabled:!!requestId&&job.data?.status==='succeeded',queryFn:async()=>check(await supabase.rpc('semantic_recall_results',{p_query:requestId!,p_limit:30})) as RecallHit[]});
 const pending=run.isPending||!!requestId&&!['succeeded','failed','cancelled'].includes(job.data?.status??'')&&!request.error&&!job.error;
 return <section className="panel p-4 mb-6 space-y-3">
   <h2 className="font-semibold">Search by meaning (local model)</h2>
   <p className="text-sm text-ink-soft">Search indexed passages by meaning rather than exact words. Your worker must have a local embedding model configured and sources indexed. Corrected passages need re-indexing; the keyword search remains available below.</p>
   <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();run.mutate();}}><input className="field-input flex-1 min-w-[200px]" value={query} maxLength={600} onChange={e=>setQuery(e.target.value)} aria-label="Meaning search" placeholder="e.g. promises about repairing roads"/><button className="btn btn-primary" disabled={pending||query.trim().length<3}>Search by meaning</button></form>
   <ErrorNote error={run.error??request.error??job.error??hits.error}/>
   {pending&&<Spinner/>}
   {job.data&&job.data.status!=='succeeded'&&<p className="text-sm" role="status">{job.data.status}: {job.data.error||job.data.message||'Waiting for worker'}</p>}
   {hits.data&&<p className="text-sm text-ink-soft">{hits.data.length?('Ranked matches for “'+request.data?.query_text+'” · '+(request.data?.model||'local model')):'No indexed passages currently visible. Index relevant sources, or use keyword search.'} Results are candidates, not fact checks; relevance is not a confidence score.</p>}
   {hits.data?.map(h=><div key={h.source_id+':'+h.segment_idx}><Citation compact sourceId={h.source_id} quote={h.quote} startMs={h.start_ms} endMs={h.end_ms} speaker={h.speaker} personName={h.person_name} showName={h.show_name} brandName={h.brand_name} date={h.aired_on} sourceTitle={h.source_title}/>{onReference&&<button className="btn btn-quiet mt-1" disabled={referenceDisabled} onClick={()=>onReference(h)}>Reference meaning-search passage</button>}</div>)}
 </section>;
}
export function IndexSourceButton({sourceId}:{sourceId:string}){
 const {org}=useOrg();
 const [jobId,setJobId]=useState<string|null>(null);
 const run=useMutation({mutationFn:async()=>check(await supabase.rpc('request_semantic_index',{p_source:sourceId})) as string,onSuccess:setJobId});
 const job=useQuery({queryKey:['semantic-index',org?.id,jobId],enabled:!!jobId,queryFn:async()=>check(await supabase.from('jobs').select('id,status,message,error,progress').eq('id',jobId!).single()) as SearchJob,refetchInterval:q=>['succeeded','failed','cancelled'].includes(q.state.data?.status??'')?false:3000});
 const pending=run.isPending||!!jobId&&!['succeeded','failed','cancelled'].includes(job.data?.status??'')&&!job.error;
 return <div className="panel p-3 my-3"><div className="flex flex-wrap items-center gap-2"><button className="btn btn-quiet" disabled={pending} onClick={()=>run.mutate()}>Index transcript for meaning search</button><span className="text-xs text-ink-soft">Local embedding model required; re-index after corrections.</span></div>
 {job.data&&<p className="text-sm mt-1" role="status">{job.data.status}: {job.data.error||job.data.message}</p>}<ErrorNote error={run.error??job.error}/></div>;
}

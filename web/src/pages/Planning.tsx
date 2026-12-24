import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { SemanticRecallPanel } from '../components/SemanticRecall';
import { Citation, ExternalLabel } from '../components/Citation';
import { Empty, ErrorNote, Field, PageHeader, Spinner } from '../components/ui';
import { useOrg } from '../lib/org';
import { usePeopleDirectory, useSearchAllowance, type RecallHit, type Finding, type ResearchQuery } from '../lib/spec';
import { check, supabase } from '../lib/supabase';
import { EDITOR_ROLES, WORK_ROLES } from '../lib/types';

interface Plan {
  episode_id: string; scope: string; questions: string; rundown: string; revision: number;
  status: 'draft' | 'in_review' | 'approved'; updated_at: string;
  episodes: { id: string; title: string; air_date: string | null; brand_id: string; show_id: string; status: string };
}
interface PlanRef { id: string; source_id: string | null; segment_idx: number | null; person_id: string | null }
interface Asset { id: string; title: string; kind: string; rights_status: string; brand_id: string; show_id: string | null; episode_id: string | null }
interface Segment { idx: number; text: string; start_ms: number | null; end_ms: number | null; speaker: string | null; person_id: string | null }
const STATE = { draft: 'Draft', in_review: 'In review', approved: 'Plan approved' };

export function PlanningPage() {
  const { org, shows, can, brandName } = useOrg();
  const [selected, setSelected] = useState('');
  const [adding,setAdding]=useState(false);
  const [showId, setShowId] = useState('');
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [scope, setScope] = useState('');
  const [season, setSeason] = useState('');
  const workShows = shows.filter(s => !s.archived_at && can(WORK_ROLES, s.brand_id, s.id));
  const chosenShow = workShows.find(s => s.id === showId) ?? workShows[0];
  const seasons = useQuery({
    queryKey: ['planning-seasons', org?.id, chosenShow?.id], enabled: !!chosenShow,
    queryFn: async () => check(await supabase.from('seasons').select('id,name').eq('org_id',org!.id).eq('show_id', chosenShow!.id).order('name')) as {id:string;name:string}[],
  });
  const plans = useQuery({
    queryKey: ['plans', org?.id], enabled: !!org,
    queryFn: async () => check(await supabase.from('episode_plans').select('*,episodes!inner(id,title,air_date,brand_id,show_id,status)').eq('episodes.org_id',org!.id).order('updated_at',{ascending:false})) as unknown as Plan[],
  });
  const create = useMutation({
    mutationFn: async () => check(await supabase.rpc('create_episode_plan',{p_show:chosenShow!.id,p_title:title,p_air_date:date||null,p_scope:scope,p_season:season||null})) as string,
    onSuccess: async id => { setTitle(''); setScope(''); setDate(''); await plans.refetch(); setSelected(id);setAdding(false); },
  });
  const current = plans.data?.find(p => p.episode_id===selected)??plans.data?.[0];
  return <>
    <PageHeader title="Episode planning" lede="Start before the show. Define your angle, find relevant people and archive material, research public sources, and prepare questions and a rundown. After broadcast, attach the recording to the same episode." actions={workShows.length>0&&plans.data?.length?<button className="btn btn-primary" onClick={()=>setAdding(!adding)}>{adding?'Close new plan':'New episode plan'}</button>:undefined} />
    {workShows.length>0 && (adding||!plans.data?.length) && <form className="panel p-5 mb-6 grid gap-3 md:grid-cols-2" onSubmit={e=>{e.preventDefault();create.mutate();}}>
      <h2 className="font-semibold md:col-span-2">Plan a new episode</h2>
      <Field label="Show"><select className="field-input" value={chosenShow?.id||''} onChange={e=>{setShowId(e.target.value);setSeason('');}}>
        {workShows.map(s=><option key={s.id} value={s.id}>{brandName(s.brand_id)} · {s.name}</option>)}
      </select></Field>
      <Field label="Season (optional)"><select className="field-input" value={season} onChange={e=>setSeason(e.target.value)}><option value="">No season</option>{seasons.data?.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      <Field label="Episode title"><input className="field-input" value={title} onChange={e=>setTitle(e.target.value)} required maxLength={300}/></Field>
      <Field label="Planned air date"><input className="field-input" type="date" value={date} onChange={e=>setDate(e.target.value)}/></Field>
      <div className="md:col-span-2"><Field label="Editorial scope" help="What should the audience learn? What is known, and what needs checking?"><textarea className="field-input min-h-[90px]" value={scope} onChange={e=>setScope(e.target.value)} required maxLength={10000}/></Field></div>
      <button className="btn btn-primary justify-self-start" disabled={create.isPending||!title.trim()||!scope.trim()}>Create episode plan</button>
      <ErrorNote error={create.error ?? seasons.error}/>
    </form>}
    <ErrorNote error={plans.error}/>
    {plans.isLoading?<Spinner/>:plans.data?.length?<div className="grid gap-5 xl:grid-cols-[280px_minmax(0,1fr)]">
      <div className="panel divide-y divide-line self-start">{plans.data.map(p=><button key={p.episode_id} onClick={()=>setSelected(p.episode_id)} className={'block text-left px-4 py-3 w-full '+(current?.episode_id===p.episode_id?'bg-line/70':'hover:bg-line/40')}>
        <strong className="block text-sm">{p.episodes.title}</strong>
        <span className="block text-xs text-ink-soft">{brandName(p.episodes.brand_id)} · {shows.find(s=>s.id===p.episodes.show_id)?.name||'Show'}</span>
        <span className="block text-xs text-ink-soft">{p.episodes.air_date||'Unscheduled'} · {STATE[p.status]}</span>
      </button>)}</div>
      {current?<PlanWorkspace key={current.episode_id} plan={current} refresh={()=>void plans.refetch()}/>:<Empty title="Choose an episode">Open a plan to work on its research and resources.</Empty>}
    </div>:<Empty title="No planned episodes">Create a plan before recording anything.</Empty>}
  </>;
}

function PlanWorkspace({plan,refresh}:{plan:Plan;refresh:()=>void}) {
  const {org,can,showName,brandName}=useOrg();
  const canEdit=can(WORK_ROLES,plan.episodes.brand_id,plan.episodes.show_id), canApprove=can(EDITOR_ROLES,plan.episodes.brand_id,plan.episodes.show_id);
  const [form,setForm]=useState({title:plan.episodes.title,date:plan.episodes.air_date||'',scope:plan.scope,questions:plan.questions,rundown:plan.rundown});
  useEffect(()=>setForm({title:plan.episodes.title,date:plan.episodes.air_date||'',scope:plan.scope,questions:plan.questions,rundown:plan.rundown}),[plan.revision,plan.episodes.title,plan.episodes.air_date,plan.scope,plan.questions,plan.rundown]);
  const dirty=form.title!==plan.episodes.title||form.date!==(plan.episodes.air_date||'')||form.scope!==plan.scope||form.questions!==plan.questions||form.rundown!==plan.rundown;
  const save=useMutation({mutationFn:async()=>check(await supabase.rpc('save_episode_plan',{p_episode:plan.episode_id,p_revision:plan.revision,p_title:form.title,p_air_date:form.date||null,p_scope:form.scope,p_questions:form.questions,p_rundown:form.rundown})),onSuccess:refresh});
  const review=useMutation({mutationFn:async(action:string)=>check(await supabase.rpc('review_episode_plan',{p_episode:plan.episode_id,p_revision:plan.revision,p_action:action})),onSuccess:refresh});
  const refs=useQuery({queryKey:['plan-refs',org?.id,plan.episode_id],queryFn:async()=>check(await supabase.from('episode_plan_refs').select('id,source_id,segment_idx,person_id').eq('episode_id',plan.episode_id).order('created_at')) as PlanRef[]});
  const directory=usePeopleDirectory(org?.id);
  const assets=useQuery({queryKey:['plan-assets',org?.id],queryFn:async()=>check(await supabase.from('sources').select('id,title,kind,rights_status,brand_id,show_id,episode_id').eq('org_id',org!.id).in('status',['ready','needs_attention']).order('created_at',{ascending:false}).limit(200)) as Asset[]});
  const episodeSources=useQuery({queryKey:['plan-episode-sources',org?.id,plan.episode_id],queryFn:async()=>check(await supabase.from('sources').select('id,title,kind,rights_status,brand_id,show_id,episode_id').eq('org_id',org!.id).eq('episode_id',plan.episode_id)) as Asset[]});
  const recommendations=useMutation({mutationFn:async()=>check(await supabase.rpc('suggest_plan_archive',{p_episode:plan.episode_id})) as {passages:RecallHit[];people:{id:string;display_name:string;title:string|null;affiliation:string|null}[]}});
  const followups=useQuery({queryKey:['plan-followups',org?.id,plan.episode_id,plan.revision],queryFn:async()=>check(await supabase.rpc('plan_followups',{p_episode:plan.episode_id})) as {questions:{source_id:string;source_title:string;segment_idx:number;question:string;quote:string}[];promises:{id:string;source_id:string;segment_idx:number;quote:string;due_on:string|null;person_name:string|null;source_title:string;start_ms:number|null;end_ms:number|null}[]}});
  const [topic,setTopic]=useState('');
  const [search,setSearch]=useState('');
  const [person,setPerson]=useState('');
  const [searchPerson,setSearchPerson]=useState('');
  const [assetFilter,setAssetFilter]=useState('');
  const [guestFilter,setGuestFilter]=useState('');
  const hits=useQuery({queryKey:['plan-recall',org?.id,search,searchPerson],enabled:!!search||!!searchPerson,
    queryFn:async()=>check(await supabase.rpc('recall_search',{p_org:org!.id,p_query:search||null,p_person:searchPerson||null,p_limit:40})) as RecallHit[]});
  const link=useMutation({mutationFn:async (a:{source?:string;idx?:number;person?:string;remove?:boolean})=>check(await supabase.rpc('set_episode_plan_ref',{p_episode:plan.episode_id,p_source:a.source??null,p_segment:a.idx??null,p_person:a.person??null,p_remove:a.remove??false})),onSuccess:()=>{void refs.refetch();refresh();}});
  // Exact matches in directory metadata are candidates; do not invent names or expertise.
  const words=guestFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const guests=(directory.data??[]).filter(p=>!p.anonymised_at&&words.every(w=>[p.display_name,p.title,p.affiliation,...p.expertise_tags].join(' ').toLowerCase().includes(w))).slice(0,15);
  const library=(assets.data??[]).filter(a=>a.title.toLowerCase().includes(assetFilter.trim().toLowerCase())).slice(0,20);
  const [web,setWeb]=useState('');
  const allowance=useSearchAllowance();
  const queries=useQuery({queryKey:['plan-web',org?.id,plan.episode_id],refetchInterval:5000,
    queryFn:async()=>check(await supabase.from('web_research_queries').select('*').eq('plan_episode_id',plan.episode_id).order('created_at',{ascending:false})) as ResearchQuery[]});
  const qids=(queries.data??[]).map(q=>q.id);
  const findings=useQuery({queryKey:['plan-findings',org?.id,qids],enabled:qids.length>0,refetchInterval:5000,
    queryFn:async()=>check(await supabase.from('external_findings').select('*').in('query_id',qids)) as Finding[]});
  const request=useMutation({mutationFn:async()=>check(await supabase.rpc('request_plan_research',{p_episode:plan.episode_id,p_query:web.trim()})),onSuccess:()=>{setWeb('');void queries.refetch();}});
  const refDisabled=!canEdit||dirty||link.isPending;
  return <div className="min-w-0 space-y-5">
    <section className="panel p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-semibold text-lg">{plan.episodes.title}</h2><span className="text-sm font-semibold">{STATE[plan.status]} · v{plan.revision}</span></div>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Episode title"><input className="field-input" disabled={!canEdit} value={form.title} onChange={e=>setForm({...form,title:e.target.value})} maxLength={300}/></Field>
        <Field label="Air date"><input type="date" className="field-input" disabled={!canEdit} value={form.date} onChange={e=>setForm({...form,date:e.target.value})}/></Field>
      </div>
      {(['scope','questions','rundown'] as const).map(k=><Field key={k} label={{scope:'Editorial scope',questions:'Questions and missed follow-ups',rundown:'Rundown, assets and production notes'}[k]}><textarea className="field-input min-h-[100px]" value={form[k]} maxLength={k==='scope'?10000:12000} disabled={!canEdit} onChange={e=>setForm({...form,[k]:e.target.value})}/></Field>)}
      <div className="flex flex-wrap gap-2">
        {canEdit&&<button className="btn btn-primary" disabled={!dirty||save.isPending||!form.title.trim()||!form.scope.trim()} onClick={()=>save.mutate()}>Save draft</button>}
        {canEdit&&plan.status==='draft'&&<button className="btn btn-quiet" disabled={dirty||review.isPending} onClick={()=>review.mutate('submit')}>Submit plan for review</button>}
        {canApprove&&plan.status==='in_review'&&<><button className="btn btn-primary" disabled={dirty||review.isPending} onClick={()=>review.mutate('approve')}>Approve plan</button><button className="btn btn-quiet" disabled={dirty||review.isPending} onClick={()=>review.mutate('return')}>Return to draft</button></>}
      </div>
      <p className="text-xs text-ink-soft">Approval is for this plan only, not for publication or reuse rights. Edits and new linked references return the plan to draft. Verify cited passages and external data before broadcast.</p>
      {dirty&&<p className="text-sm text-ink-soft">Save changes before linking resources or reviewing.</p>}<ErrorNote error={save.error??review.error}/>
    </section>
    <section className="panel p-5 space-y-3">
      <h2 className="font-semibold text-lg">Selected guests and archive references</h2>
      <p className="text-sm text-ink-soft">Links follow current permissions and transcript corrections. A proposed guest has not been contacted or booked.</p>
      <ErrorNote error={refs.error??link.error}/>
      {refs.data?.length?refs.data.map(r=><div className="border-b border-line pb-3" key={r.id}>
        {r.person_id?<Link to="/people/$personId" params={{personId:r.person_id}} className="font-semibold underline">{directory.data?.find(p=>p.id===r.person_id)?.display_name??'Guest record'}</Link>:<LinkedAsset refItem={r}/>}
        {canEdit&&<button disabled={refDisabled} className="btn btn-quiet mt-2" onClick={()=>link.mutate({source:r.source_id??undefined,idx:r.segment_idx??undefined,person:r.person_id??undefined,remove:true})}>Remove reference</button>}
      </div>):<p className="text-sm text-ink-faint">No linked resources yet.</p>}
    </section>
    <section className="panel p-5 space-y-3">
      <h2 className="font-semibold text-lg">Find people and what they said</h2>
      <div className="bg-paper rounded p-3 space-y-2">
        <h3 className="font-semibold">Unfinished questions and commitments</h3>
        <p className="text-xs text-ink-soft">From accepted previous show reports and tracked promises relevant to your saved scope or linked resources. Check the original evidence; an overdue promise is not proof of a broken promise.</p><ErrorNote error={followups.error}/>
        {followups.data?.questions.map((f,i)=><div key={f.source_id+':'+i} className="border-b border-line py-2"><p className="font-semibold text-sm">{f.question}</p><p className="text-xs text-ink-soft">“{f.quote}” · <Link to="/sources/$sourceId" params={{sourceId:f.source_id}} className="underline">{f.source_title}</Link></p>{canEdit&&<button className="btn btn-quiet" onClick={()=>setForm({...form,questions:[form.questions,f.question].filter(Boolean).join('\n')})}>Add question to draft</button>}</div>)}
        {followups.data?.promises.map(f=><div key={f.id} className="border-b border-line py-2"><p className="text-sm font-semibold">Tracked commitment · Due {f.due_on||'date unknown'}</p><Citation compact sourceId={f.source_id} quote={f.quote} startMs={f.start_ms} endMs={f.end_ms} personName={f.person_name} sourceTitle={f.source_title}/>{canEdit&&<button className="btn btn-quiet" disabled={refDisabled||refs.data?.some(r=>r.source_id===f.source_id&&r.segment_idx===f.segment_idx)} onClick={()=>link.mutate({source:f.source_id,idx:f.segment_idx})}>Reference commitment passage</button>}</div>)}
        {followups.data&&!followups.data.questions.length&&!followups.data.promises.length&&<p className="text-xs text-ink-faint">No matching accepted follow-ups or tracked commitments yet.</p>}
      </div>
      <p className="text-sm text-ink-soft">Surface matching archive passages and people from the saved scope (keyword relevance; not semantic AI). Review candidates before adding them.</p>
      <button className="btn btn-primary" disabled={dirty||recommendations.isPending} onClick={()=>recommendations.mutate()}>Find resources for this scope</button>
      <ErrorNote error={recommendations.error}/>
      {recommendations.data&&<div className="space-y-3 bg-paper p-3 rounded">
        <h3 className="font-semibold">Scope matches</h3>
        {recommendations.data.people.map(p=><div key={p.id} className="flex items-center gap-2"><Link to="/people/$personId" params={{personId:p.id}} className="underline font-semibold">{p.display_name}</Link><span className="text-xs text-ink-soft">{p.title} {p.affiliation}</span>{canEdit&&<button className="btn btn-quiet ml-auto" disabled={refDisabled||refs.data?.some(r=>r.person_id===p.id)} onClick={()=>link.mutate({person:p.id})}>Add guest</button>}</div>)}
        {recommendations.data.passages.map(h=><div key={h.source_id+':'+h.segment_idx}><Citation compact sourceId={h.source_id} quote={h.quote} startMs={h.start_ms} endMs={h.end_ms} personName={h.person_name} speaker={h.speaker} showName={h.show_name} brandName={h.brand_name} sourceTitle={h.source_title} date={h.aired_on}/>{canEdit&&<button className="btn btn-quiet" disabled={refDisabled||refs.data?.some(r=>r.source_id===h.source_id&&r.segment_idx===h.segment_idx)} onClick={()=>link.mutate({source:h.source_id,idx:h.segment_idx})}>Reference passage</button>}</div>)}
        {!recommendations.data.passages.length&&!recommendations.data.people.length&&<p className="text-sm">No matches in the visible archive or directory. Try a focused topic search below.</p>}
      </div>}
      <Field label="Search guest directory" help="Search verified directory names, affiliation, title or expertise tags."><input className="field-input" value={guestFilter} onChange={e=>setGuestFilter(e.target.value)} placeholder="e.g. road engineer"/></Field>
      <ErrorNote error={directory.error}/>
      {guests.map(p=><div className="flex flex-wrap items-center gap-2 py-2 border-b border-line" key={p.id}>
        <Link to="/people/$personId" params={{personId:p.id}} className="font-semibold underline">{p.display_name}</Link><span className="text-xs text-ink-soft">{[p.title,p.affiliation].filter(Boolean).join(' · ')}</span>
        <button className="btn btn-quiet ml-auto" onClick={()=>{setPerson(p.id);setSearch('');setSearchPerson(p.id);}}>Past quotes</button>
        {canEdit&&<button className="btn btn-quiet" disabled={refDisabled||refs.data?.some(r=>r.person_id===p.id)} onClick={()=>link.mutate({person:p.id})}>Add guest</button>}
      </div>)}
      <form className="grid md:grid-cols-[1fr_1fr_auto] gap-2 items-end" onSubmit={e=>{e.preventDefault();setSearch(topic.trim());setSearchPerson(person);}}>
        <Field label="Archive topic"><input className="field-input" value={topic} onChange={e=>setTopic(e.target.value)} placeholder="e.g. flooded road"/></Field>
        <Field label="Person"><select className="field-input" value={person} onChange={e=>setPerson(e.target.value)}><option value="">Anyone</option>{directory.data?.filter(p=>!p.anonymised_at).map(p=><option value={p.id} key={p.id}>{p.display_name}</option>)}</select></Field>
        <button className="btn btn-primary" disabled={!topic.trim()&&!person}>Search archive</button>
      </form>
      <ErrorNote error={hits.error}/>
      {hits.isFetching?<Spinner/>:hits.data?.map(h=><div key={h.source_id+':'+h.segment_idx}><Citation sourceId={h.source_id} quote={h.quote} startMs={h.start_ms} endMs={h.end_ms} personName={h.person_name} speaker={h.speaker} showName={h.show_name} brandName={h.brand_name} date={h.aired_on} sourceTitle={h.source_title} compact/>
        {canEdit&&<button className="btn btn-quiet mt-1" disabled={refDisabled||refs.data?.some(r=>r.source_id===h.source_id&&r.segment_idx===h.segment_idx)} onClick={()=>link.mutate({source:h.source_id,idx:h.segment_idx})}>Reference exact passage</button>}</div>)}
      {hits.data?.length===0&&<p className="text-sm text-ink-soft">No visible matching passages. Try another term or person.</p>}
    </section>
    <SemanticRecallPanel initialQuery={plan.scope} referenceDisabled={refDisabled} onReference={canEdit?h=>link.mutate({source:h.source_id,idx:h.segment_idx}):undefined}/>
    <section className="panel p-5 space-y-3">
      <h2 className="font-semibold text-lg">Library assets</h2>
      <p className="text-sm text-ink-soft">Reference an existing recording, transcript or notes. Rights status is not automatically cleared.</p>
      <input className="field-input" aria-label="Filter library assets" placeholder="Filter recent library assets" value={assetFilter} onChange={e=>setAssetFilter(e.target.value)}/>
      <ErrorNote error={assets.error}/>
      {library.map(a=><div key={a.id} className="flex flex-wrap gap-2 items-center border-b border-line py-2"><Link to="/sources/$sourceId" params={{sourceId:a.id}} className="font-semibold underline">{a.title}</Link><span className="text-xs text-ink-soft">{brandName(a.brand_id)} · {showName(a.show_id)} · {a.kind} · Rights: {a.rights_status}</span>
      {canEdit&&<button className="btn btn-quiet ml-auto" disabled={refDisabled||refs.data?.some(r=>r.source_id===a.id&&r.segment_idx===null)} onClick={()=>link.mutate({source:a.id})}>Reference asset</button>}</div>)}
    </section>
    <section className="panel p-5 space-y-3">
      <h2 className="font-semibold text-lg">External research</h2>
      <p className="text-sm text-ink-soft">Search public sources using the configured capped provider. Enter only public search terms, not confidential planning material. Results are candidates, not verified facts.</p>
      {allowance.data?.map(a=><span key={a.provider} className="text-xs text-ink-soft mr-3">{a.label}: {a.remaining} remaining</span>)}
      {canEdit&&<form className="flex gap-2 flex-wrap" onSubmit={e=>{e.preventDefault();request.mutate();}}><input className="field-input flex-1 min-w-[200px]" aria-label="Public web search" value={web} onChange={e=>setWeb(e.target.value)} maxLength={300} placeholder="Search public news or data"/><button className="btn btn-primary" disabled={request.isPending||web.trim().length<3}>Search web</button></form>}
      <ErrorNote error={queries.error??findings.error??request.error}/>
      {queries.data?.map(q=><div key={q.id} className="border-t border-line pt-3"><strong className="text-sm">{q.query_text}</strong><p className="text-xs text-ink-soft">{q.status} {q.notice||q.error||''}</p>
      {findings.data?.filter(f=>f.query_id===q.id).map(f=><article className="mt-3" key={f.id}><ExternalLabel/><p className="text-sm font-semibold"><a href={f.url} rel="noopener noreferrer" target="_blank" className="underline">{f.title}</a></p><p className="text-sm">{f.excerpt}</p><p className="text-xs text-ink-faint">{f.publisher} · {f.published_on||'Date not supplied'} · Unverified research lead</p></article>)}</div>)}
    </section>
    <section className="panel p-5">
      <h2 className="font-semibold text-lg">After the show</h2><p className="text-sm text-ink-soft mb-3">On the Sources page add your recording or transcript, choose this show and select this planned episode. The post-show brief and approval workflow continues from that recording.</p>
      <Link to="/sources" className="btn btn-primary">Add recording or transcript</Link>
      <ErrorNote error={episodeSources.error}/>
      {episodeSources.data?.map(a=><p key={a.id} className="mt-2"><Link to="/sources/$sourceId" params={{sourceId:a.id}} className="underline">{a.title}</Link></p>)}
    </section>
  </div>;
}
function LinkedAsset({refItem:r}:{refItem:PlanRef}) {
  const {org,brandName,showName}=useOrg();
  const src=useQuery({queryKey:['planned-source',org?.id,r.source_id],enabled:!!r.source_id,queryFn:async()=>check(await supabase.from('sources').select('id,title,kind,rights_status,brand_id,show_id,episode_id').eq('id',r.source_id!).eq('org_id',org!.id).maybeSingle()) as Asset|null});
  const seg=useQuery({queryKey:['planned-segment',org?.id,r.source_id,r.segment_idx],enabled:!!r.source_id&&r.segment_idx!==null,queryFn:async()=>check(await supabase.from('transcript_segments').select('idx,text,start_ms,end_ms,speaker,person_id').eq('source_id',r.source_id!).eq('org_id',org!.id).eq('idx',r.segment_idx!).maybeSingle()) as Segment|null});
  const dir=usePeopleDirectory(org?.id);
  if(src.isLoading||seg.isLoading)return <Spinner/>;
  if(src.error||seg.error)return <ErrorNote error={src.error??seg.error}/>;
  if(!src.data)return <p className="text-sm text-ink-soft">Resource no longer accessible.</p>;
  if(seg.data)return <Citation compact sourceId={src.data.id} sourceTitle={src.data.title} quote={seg.data.text} startMs={seg.data.start_ms} endMs={seg.data.end_ms} speaker={seg.data.speaker} personName={dir.data?.find(p=>p.id===seg.data?.person_id)?.display_name} brandName={brandName(src.data.brand_id)} showName={showName(src.data.show_id)}/>;
  return <><Link to="/sources/$sourceId" params={{sourceId:src.data.id}} className="underline font-semibold">{src.data.title}</Link><p className="text-xs text-ink-soft">{r.segment_idx===null?'Library asset':'Passage no longer available'} · Rights: {src.data.rights_status}</p></>;
}

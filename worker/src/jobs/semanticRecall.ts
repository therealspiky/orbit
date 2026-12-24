import { createHash } from 'node:crypto';
import { type Db, getSource, getSegments, jobProgress } from '../lib/db.js';
import { PermanentError, type JobRow } from '../types.js';

export interface EmbeddingSettings { url: string; model: string }
export function localEmbeddingSettings(env:NodeJS.ProcessEnv=process.env):EmbeddingSettings|null {
  if(!env.SEMANTIC_EMBED_URL||!env.SEMANTIC_EMBED_MODEL)return null;
  const url=new URL(env.SEMANTIC_EMBED_URL);
  // Prevent inadvertent external transmission of archive content. Local
  // container deployments may use the explicit host.docker.internal alias.
  if(url.protocol!=='http:'||!['localhost','127.0.0.1','[::1]','host.docker.internal'].includes(url.hostname)||url.username||url.password) {
    throw new PermanentError('Semantic embedding endpoint must be local (HTTP loopback or host.docker.internal)');
  }
  if(/cloud/i.test(env.SEMANTIC_EMBED_MODEL))throw new PermanentError('Use a locally downloaded embedding model, not a cloud model');
  return {url:new URL('/api/embed',url).toString(),model:env.SEMANTIC_EMBED_MODEL};
}

export async function embed(settings:EmbeddingSettings,texts:string[],fetchImpl:typeof fetch=fetch):Promise<number[][]>{
  const r=await fetchImpl(settings.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:settings.model,input:texts,truncate:false}),signal:AbortSignal.timeout(120_000),redirect:'error'});
  if(!r.ok)throw new Error(`Local embedding endpoint returned HTTP ${r.status}; confirm the model is installed`);
  const data=await r.json() as {embeddings?:unknown};
  if(!Array.isArray(data.embeddings)||data.embeddings.length!==texts.length)throw new Error('Embedding model returned a mismatched batch');
  let dims=0;
  return data.embeddings.map((v:unknown)=>{
    if(!Array.isArray(v)||v.length<2||v.length>4096||v.some(x=>typeof x!=='number'||!Number.isFinite(x))||(dims!==0&&dims!==v.length))throw new Error('Invalid embedding vector');
    dims=v.length;const norm=Math.hypot(...v);
    if(!Number.isFinite(norm)||norm===0)throw new Error('Empty embedding vector');
    return v.map(x=>x/norm);
  });
}
export const textHash=(s:string)=>createHash('md5').update(s).digest('hex');

export async function runSemantic(job:JobRow,db:Db):Promise<Record<string,unknown>>{
  const settings=localEmbeddingSettings();
  if(!settings)throw new PermanentError('Meaning search is not configured. Set SEMANTIC_EMBED_URL and SEMANTIC_EMBED_MODEL on the local worker.');
  if(job.kind==='semantic_query'){
    const id=String(job.payload.query_id??'');
    const {data:q,error}=await db.from('semantic_queries').select('id,org_id,query_text,created_by,job_id').eq('id',id).maybeSingle();
    if(error)throw new Error(error.message);
    if(!q||q.org_id!==job.org_id||q.job_id!==job.id||q.created_by!==job.created_by)throw new PermanentError('Invalid meaning-search request');
    const [vector]=await embed(settings,[q.query_text]);
    const upd=await db.from('semantic_queries').update({model:settings.model,embedding:vector}).eq('id',id).eq('org_id',job.org_id);
    if(upd.error)throw new Error(upd.error.message);
    return {model:settings.model};
  }
  if(job.kind!=='semantic_index')throw new PermanentError('Unexpected semantic job');
  const src=await getSource(db,String(job.payload.source_id??''));
  if(src.org_id!==job.org_id||!['ready','needs_attention'].includes(src.status))throw new PermanentError('Source belongs to another organisation or transcript not ready');
  const segments=(await getSegments(db,src.id)).filter(s=>s.text.trim());
  if(!segments.length)throw new PermanentError('No transcript passages to index');
  let count=0;
  for(let i=0;i<segments.length;i+=32){
    const batch=segments.slice(i,i+32),vectors=await embed(settings,batch.map(s=>s.text));
    const res=await db.from('segment_embeddings').upsert(batch.map((s,j)=>({org_id:src.org_id,source_id:src.id,segment_idx:s.idx,text_hash:textHash(s.text),model:settings.model,embedding:vectors[j]})),{onConflict:'source_id,segment_idx,model'});
    if(res.error)throw new Error(res.error.message);
    count+=batch.length;
    await jobProgress(db,job.id,Math.floor(count*95/segments.length),`Indexed ${count}/${segments.length} passages`);
  }
  return {model:settings.model,indexed:count};
}

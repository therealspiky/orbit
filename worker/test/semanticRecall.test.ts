import { describe,expect,it,vi } from 'vitest';
import { localEmbeddingSettings,embed,textHash } from '../src/jobs/semanticRecall.js';
describe('optional local embedding search',()=>{
 it('defaults off and rejects public/cloud endpoints',()=>{
   expect(localEmbeddingSettings({})).toBeNull();
   expect(()=>localEmbeddingSettings({SEMANTIC_EMBED_URL:'https://example.com',SEMANTIC_EMBED_MODEL:'embeddinggemma'})).toThrow(/local/);
   expect(()=>localEmbeddingSettings({SEMANTIC_EMBED_URL:'http://localhost:11434',SEMANTIC_EMBED_MODEL:'cloud-model'})).toThrow(/cloud/);
 });
 it('uses batched local embeddings and normalizes all vectors',async()=>{
   const cfg=localEmbeddingSettings({SEMANTIC_EMBED_URL:'http://127.0.0.1:11434',SEMANTIC_EMBED_MODEL:'embeddinggemma'})!;
   const f=vi.fn(async()=>new Response(JSON.stringify({embeddings:[[3,4],[0,2]]})));
   expect(await embed(cfg,['roads','flooding'],f as unknown as typeof fetch)).toEqual([[.6,.8],[0,1]]);
   expect(f).toHaveBeenCalledWith('http://127.0.0.1:11434/api/embed',expect.objectContaining({method:'POST',redirect:'error'}));
 });
 it('refuses missing and inconsistent vectors',async()=>{
   const cfg={url:'http://localhost:11434/api/embed',model:'test'};
   for(const embeddings of [[],[[0,0]],[[1,2],[1,2,3]]]){
     await expect(embed(cfg,embeddings.length===2?['a','b']:['a'],async()=>new Response(JSON.stringify({embeddings})))).rejects.toThrow();
   }
 });
 it('a correction changes the hash used by the database freshness check',()=>{
   expect(textHash('road')).not.toBe(textHash('roads'));
   expect(textHash('road')).toBe('3c68cbe461787ba38509df85e731f1a6');
 });
});

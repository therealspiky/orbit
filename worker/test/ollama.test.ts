import { test,expect,vi } from 'vitest';
import {z} from 'zod';
import { OllamaLlm } from '../src/lib/llm.js';
const call={model:'local-test',system:'system',user:'test',toolName:'draft',toolDescription:'draft',schema:z.object({text:z.string()}),maxTokens:100};
test('locally constrained JSON, validated before use',async()=>{
 const f=vi.fn(async()=>new Response(JSON.stringify({model:'local-test',message:{content:'{"text":"sample"}'},done_reason:'stop'})));
 const r=await new OllamaLlm('http://localhost:11434',4096,f as unknown as typeof fetch).structured(call);
 expect(r.value.text).toBe('sample');expect(r.model).toBe('ollama:local-test');
 expect(f).toHaveBeenCalledWith('http://localhost:11434/api/chat',expect.objectContaining({redirect:'error'}));
});
test('reject remote endpoints, cloud models and truncated/invalid result',async()=>{
 expect(()=>new OllamaLlm('https://example.com',4096)).toThrow();
 const f=async()=>new Response(JSON.stringify({message:{content:'{"text":4}'},done_reason:'stop'}));
 const l=new OllamaLlm('http://localhost:11434',4096,f);
 await expect(l.structured({...call,model:'cloud-model'})).rejects.toThrow();
 await expect(l.structured(call)).rejects.toThrow(/schema/);
});

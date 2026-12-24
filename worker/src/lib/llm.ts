import Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';
import { toolSchema } from './schemas.js';
import { PermanentError } from '../types.js';

export interface StructuredCall<T> {
  model: string;
  system: string;
  /** Large, reusable context (the transcript). Sent as a cached system block. */
  cachedContext?: string;
  user: string;
  toolName: string;
  toolDescription: string;
  schema: z.ZodType<T>;
  maxTokens: number;
}

export interface StructuredResult<T> {
  value: T;
  model: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface LlmClient {
  structured<T>(call: StructuredCall<T>): Promise<StructuredResult<T>>;
}

/** Rough token estimate (≈3.5 chars/token) used to stay under model price/length tiers. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export class AnthropicLlm implements LlmClient {
  private client: Anthropic;
  /**
   * Keys not scoped to a workspace in the Anthropic Console must name the
   * workspace on every request (anthropic-workspace-id header).
   */
  private configured: boolean;
  constructor(apiKey: string, workspaceId?: string) {
    this.configured = Boolean(apiKey);
    this.client = new Anthropic({
      apiKey: apiKey || 'not-configured', maxRetries: 3,
      defaultHeaders: workspaceId ? { 'anthropic-workspace-id': workspaceId } : undefined,
    });
  }

  async structured<T>(call: StructuredCall<T>): Promise<StructuredResult<T>> {
    if (!this.configured) throw new PermanentError('ANTHROPIC_API_KEY is not set on the worker, so AI analysis and briefs cannot run.');
    const system: Anthropic.TextBlockParam[] = [{ type: 'text', text: call.system }];
    if (call.cachedContext) {
      system.push({ type: 'text', text: call.cachedContext, cache_control: { type: 'ephemeral' } });
    }
    const tool: Anthropic.Tool = {
      name: call.toolName,
      description: call.toolDescription,
      input_schema: toolSchema(call.schema) as Anthropic.Tool.InputSchema,
    };
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: call.user }];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    // One corrective retry: schema errors are returned to the model verbatim.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.client.messages.create({
        model: call.model,
        max_tokens: call.maxTokens,
        system,
        messages,
        tools: [tool],
        tool_choice: { type: 'tool', name: call.toolName },
      });
      usage.input += res.usage.input_tokens;
      usage.output += res.usage.output_tokens;
      usage.cacheRead += res.usage.cache_read_input_tokens ?? 0;
      usage.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;
      const block = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      if (!block) throw new Error(`Model returned no ${call.toolName} call (stop: ${res.stop_reason})`);
      const parsed = call.schema.safeParse(block.input);
      if (parsed.success) return { value: parsed.data, model: res.model, usage };
      if (res.stop_reason === 'max_tokens') {
        throw new Error(`Model output was truncated at ${call.maxTokens} tokens`);
      }
      messages.push({ role: 'assistant', content: res.content });
      messages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: block.id,
          is_error: true,
          content: `The input did not match the schema. Fix these problems and call ${call.toolName} again:\n${parsed.error.message.slice(0, 4000)}`,
        }],
      });
    }
    throw new Error(`Model output failed schema validation twice for ${call.toolName}`);
  }
}

/** Explicit opt-in, machine-local Ollama JSON schema generation. The same
 * deterministic evidence validators run on the result; no cloud fallback. */
export class OllamaLlm implements LlmClient {
  private endpoint: string;
  constructor(url:string, private numCtx:number,private fetchImpl:typeof fetch=fetch) {
    const u=new URL(url);
    if(u.protocol!=='http:'||!['localhost','127.0.0.1','[::1]','host.docker.internal'].includes(u.hostname)||u.username||u.password)throw new PermanentError('Local model endpoint must be loopback or host.docker.internal');
    if(!Number.isInteger(numCtx)||numCtx<4096||numCtx>262144)throw new PermanentError('OLLAMA_NUM_CTX must be 4096–262144');
    this.endpoint=new URL('/api/chat',u).toString();
  }
  async structured<T>(call:StructuredCall<T>):Promise<StructuredResult<T>> {
    if(!call.model||/cloud/i.test(call.model))throw new PermanentError('Select an installed local model; no cloud fallback');
    const schema=toolSchema(call.schema);
    const user=call.user+'\nReturn JSON matching the supplied schema. No commentary.';
    const context=[call.system,call.cachedContext??'',JSON.stringify(schema)].join('\n\n');
    if(estimateTokens(context+user)+call.maxTokens>this.numCtx*.9)throw new PermanentError('Source exceeds configured local model context. Choose a larger supported context or shorter source; no silent truncation.');
    const messages=[{role:'system',content:context},{role:'user',content:user}];
    const usage={input:0,output:0,cacheRead:0,cacheWrite:0};
    for(let attempt=0;attempt<2;attempt++){
      const res=await this.fetchImpl(this.endpoint,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:call.model,stream:false,format:schema,messages,options:{temperature:0,num_ctx:this.numCtx,num_predict:call.maxTokens}}),signal:AbortSignal.timeout(10*60_000)});
      if(!res.ok)throw new Error(`Local model returned HTTP ${res.status}; check installed model and worker capacity`);
      const result=await res.json() as {model?:string;message?:{content?:string};done_reason?:string;prompt_eval_count?:number;eval_count?:number};
      usage.input+=result.prompt_eval_count??0;usage.output+=result.eval_count??0;
      if(result.done_reason==='length')throw new Error('Local model output was truncated; no draft was saved');
      const response=result.message?.content??'';
      let value:unknown;try{value=JSON.parse(response);}catch{value=null;}
      const parsed=call.schema.safeParse(value);
      if(parsed.success)return {value:parsed.data,model:`ollama:${result.model??call.model}`,usage};
      // Keep retry instruction safe; validation messages can contain data from the response.
      messages.push({role:'assistant',content:response},{role:'user',content:'The JSON failed validation. Return one complete JSON object following the provided schema.'});
    }
    throw new Error(`Local model output failed schema validation twice for ${call.toolName}`);
  }
}

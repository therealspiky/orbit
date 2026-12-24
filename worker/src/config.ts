import { existsSync } from 'node:fs';
import { hostname } from 'node:os';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

export type TranscribeProvider = 'openai' | 'deepgram' | 'local';

export interface Config {
  supabaseUrl: string;
  supabaseServiceKey: string;
  anthropicKey: string;
  llmProvider?: 'anthropic'|'ollama';
  ollamaUrl?: string;
  ollamaNumCtx?: number;
  anthropicWorkspaceId?: string;
  transcribeProvider: TranscribeProvider;
  openaiKey?: string;
  openaiTranscribeModel: string;
  deepgramKey?: string;
  deepgramModel: string;
  /** Local faster-whisper (TRANSCRIBE_PROVIDER=local): CTranslate2 model folder and Python with faster-whisper. */
  whisperModelDir?: string;
  whisperPython: string;
  /** Web search for the research layer (optional): providers tried in order, each within its free allowance. */
  search: SearchSettings;
  analysisModel: string;
  briefModel: string;
  workerId: string;
  pollMs: number;
  maxUploadMb: number;
  chunkSeconds: number;
  googleClientId?: string;
  googleClientSecret?: string;
  youtubeApiKey?: string;
}

export type SearchProviderName = 'brave' | 'google' | 'tavily';
export interface SearchSettings {
  order: SearchProviderName[];
  braveKey?: string;
  /** Searches per calendar month (UTC). Brave's $5 monthly credit covers about 1,000. */
  braveMonthlyLimit: number;
  googleKey?: string;
  /** Programmable Search Engine ID ("cx"). */
  googleCx?: string;
  /** Searches per day (resets at midnight Pacific time). Google's free quota is 100. */
  googleDailyLimit: number;
  tavilyKey?: string;
  tavilyMonthlyLimit: number;
}

function searchSettings(): SearchSettings {
  const env = process.env;
  // Older single-provider settings still work.
  const legacy = env.SEARCH_PROVIDER === 'tavily' ? 'tavily' : env.SEARCH_PROVIDER === 'brave' || env.SEARCH_API_KEY ? 'brave' : null;
  const order = (env.SEARCH_PROVIDERS ?? (legacy ?? 'brave,google'))
    .split(',').map((x) => x.trim().toLowerCase())
    .filter((x): x is SearchProviderName => x === 'brave' || x === 'google' || x === 'tavily');
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : d);
  return {
    order: [...new Set(order)],
    braveKey: env.BRAVE_SEARCH_API_KEY || (legacy === 'brave' ? env.SEARCH_API_KEY : undefined) || undefined,
    braveMonthlyLimit: num(env.BRAVE_MONTHLY_LIMIT, 1000),
    googleKey: env.GOOGLE_SEARCH_API_KEY || undefined,
    googleCx: env.GOOGLE_SEARCH_ENGINE_ID || undefined,
    googleDailyLimit: num(env.GOOGLE_DAILY_LIMIT, 100),
    tavilyKey: env.TAVILY_API_KEY || (legacy === 'tavily' ? env.SEARCH_API_KEY : undefined) || undefined,
    tavilyMonthlyLimit: num(env.TAVILY_MONTHLY_LIMIT, 1000),
  };
}

/** Loads worker/.env if present (real environment variables take precedence). */
function loadDotEnv() {
  if (!existsSync('.env')) return;
  const before = { ...process.env };
  process.loadEnvFile('.env');
  for (const [k, v] of Object.entries(before)) if (v !== undefined) process.env[k] = v;
}

export function loadConfig(): Config {
  loadDotEnv();
  const transcribeProvider = (process.env.TRANSCRIBE_PROVIDER ?? 'openai') as TranscribeProvider;
  if (!['openai', 'deepgram', 'local'].includes(transcribeProvider)) {
    throw new Error(`TRANSCRIBE_PROVIDER must be openai, deepgram or local, got ${transcribeProvider}`);
  }
  const llmProvider=process.env.LLM_PROVIDER??'anthropic';
  if(llmProvider!=='anthropic'&&llmProvider!=='ollama')throw new Error('LLM_PROVIDER must be anthropic or ollama');
  if(llmProvider==='ollama'&&(!process.env.OLLAMA_ANALYSIS_MODEL||!process.env.OLLAMA_BRIEF_MODEL))throw new Error('Set both OLLAMA_ANALYSIS_MODEL and OLLAMA_BRIEF_MODEL to installed local model names');
  const cfg: Config = {
    supabaseUrl: req('SUPABASE_URL'),
    supabaseServiceKey: req('SUPABASE_SERVICE_ROLE_KEY'),
    // Optional so transcription, clips and web research run without it; AI jobs refuse clearly when it is missing.
    anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
    llmProvider,
    ollamaUrl:process.env.OLLAMA_URL??'http://127.0.0.1:11434',
    ollamaNumCtx:Number(process.env.OLLAMA_NUM_CTX??32768),
    anthropicWorkspaceId: process.env.ANTHROPIC_WORKSPACE_ID || undefined,
    transcribeProvider,
    openaiKey: process.env.OPENAI_API_KEY,
    // whisper-1 returns real segment timestamps via verbose_json.
    openaiTranscribeModel: process.env.OPENAI_TRANSCRIBE_MODEL ?? 'whisper-1',
    deepgramKey: process.env.DEEPGRAM_API_KEY,
    deepgramModel: process.env.DEEPGRAM_MODEL ?? 'nova-3',
    whisperModelDir: process.env.WHISPER_MODEL_DIR || undefined,
    whisperPython: process.env.WHISPER_PYTHON ?? 'python3',
    search: searchSettings(),
    analysisModel: llmProvider==='ollama'?process.env.OLLAMA_ANALYSIS_MODEL!:process.env.ANALYSIS_MODEL ?? 'claude-haiku-5-5',
    briefModel: llmProvider==='ollama'?process.env.OLLAMA_BRIEF_MODEL!:process.env.BRIEF_MODEL ?? 'claude-sonnet-5-5',
    workerId: process.env.WORKER_ID ?? `${hostname()}-${process.pid}`,
    pollMs: Number(process.env.POLL_MS ?? 3000),
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 2048),
    chunkSeconds: Number(process.env.CHUNK_SECONDS ?? 600),
    // YouTube (optional): OAuth client for connecting channels, API key for video details.
    googleClientId: process.env.GOOGLE_CLIENT_ID || undefined,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || undefined,
    youtubeApiKey: process.env.YOUTUBE_API_KEY || undefined,
  };
  // Transcription keys are checked by the recording module (transcript-only instances do not need them).
  return cfg;
}

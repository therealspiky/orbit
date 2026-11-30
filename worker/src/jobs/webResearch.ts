import type { Config, SearchProviderName } from '../config.js';
import { audit, must, type Db } from '../lib/db.js';
import { PermanentError, type JobRow } from '../types.js';

/**
 * Web research layer (spec §6.8, US-044). Calls server-side search APIs and stores each result as an
 * external finding: URL, publisher, title, published date (null when unknown — never invented),
 * retrieval time and a short excerpt. Findings stay in the External panel until an editor confirms one.
 *
 * Runs on free allowances: providers are tried in order (Brave, then Google by default), each capped at
 * its free quota through claim_search_quota, so Orb.IT stops before paid usage. When every allowance is
 * spent the query is marked quota_exhausted with a plain notice saying when searching resumes.
 */
export interface RawResult { url: string; title: string; excerpt: string; published: string | null; publisher?: string | null; raw: unknown }

/** The provider says its quota or credit is spent (not a transient failure). */
export class QuotaError extends Error {}

export interface QuotaWindow { period: string; resetsAt: Date }
export interface SearchProvider {
  name: SearchProviderName;
  label: string;
  limit: number;
  window(now: Date): QuotaWindow;
  search(query: string): Promise<RawResult[]>;
}

/** Calendar month in UTC: '2026-11', resetting on the 1st. */
export function monthlyWindow(now: Date): QuotaWindow {
  return { period: now.toISOString().slice(0, 7), resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}

/** Google's daily quota resets at midnight Pacific time. */
export function pacificDayWindow(now: Date): QuotaWindow {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map((p) => [p.type, p.value]));
  const [y, m, d] = [Number(parts.year), Number(parts.month), Number(parts.day)];
  // Next Pacific midnight is 08:00 UTC (PST) or 07:00 UTC (PDT).
  let reset = new Date(Date.UTC(y, m - 1, d + 1, 8));
  const hourThere = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(reset));
  if (hourThere === 1) reset = new Date(reset.getTime() - 3600_000);
  return { period: `${parts.year}-${parts.month}-${parts.day}`, resetsAt: reset };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function braveProvider(key: string, limit: number, fetchImpl: typeof fetch = fetch): SearchProvider {
  return {
    name: 'brave', label: 'Brave', limit, window: monthlyWindow,
    async search(query) {
      const u = new URL('https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', query); u.searchParams.set('count', '10');
      for (let attempt = 0; ; attempt++) {
        const res = await fetchImpl(u, { headers: { 'X-Subscription-Token': key, Accept: 'application/json' } });
        if (res.status === 402) throw new QuotaError('Brave reports the monthly credit is used up');
        if (res.status === 429) {
          // X-RateLimit-Remaining lists the per-second window first and the monthly window last.
          const remaining = (res.headers.get('x-ratelimit-remaining') ?? '').split(',').map((x) => Number(x.trim()));
          if (remaining.length > 1 && remaining[remaining.length - 1] === 0) throw new QuotaError('Brave reports the monthly quota is used up');
          if (attempt === 0) { await wait(1100); continue; } // per-second limit: one polite retry
          throw new Error('Brave search is rate limiting requests; try again shortly');
        }
        if (!res.ok) throw new Error(`Brave search failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json()) as { web?: { results?: any[] } };
        return (body.web?.results ?? []).map((r) => ({
          url: String(r.url ?? ''), title: String(r.title ?? ''), excerpt: String(r.description ?? ''),
          published: typeof r.page_age === 'string' ? r.page_age : null, publisher: r.profile?.name ?? r.meta_url?.hostname ?? null, raw: r,
        }));
      }
    },
  };
}

/** Google Programmable Search (Custom Search JSON API). Google stops serving it on 1 January 2027. */
export const GOOGLE_CSE_SHUTDOWN = new Date('2027-01-01T00:00:00Z');

export function googleProvider(key: string, cx: string, limit: number, fetchImpl: typeof fetch = fetch): SearchProvider {
  return {
    name: 'google', label: 'Google', limit, window: pacificDayWindow,
    async search(query) {
      const u = new URL('https://www.googleapis.com/customsearch/v1');
      u.searchParams.set('key', key); u.searchParams.set('cx', cx); u.searchParams.set('q', query); u.searchParams.set('num', '10');
      const res = await fetchImpl(u, { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 500);
        if (res.status === 429 || (res.status === 403 && /quota|limit/i.test(text))) throw new QuotaError('Google reports the daily quota is used up');
        throw new Error(`Google search failed (${res.status}): ${text.replace(key, '***').slice(0, 200)}`);
      }
      const body = (await res.json()) as { items?: any[] };
      return (body.items ?? []).map((r) => {
        const meta = r.pagemap?.metatags?.[0] ?? {};
        const published = meta['article:published_time'] ?? meta['og:updated_time'] ?? meta['date'] ?? null;
        return {
          url: String(r.link ?? ''), title: String(r.title ?? ''), excerpt: String(r.snippet ?? ''),
          published: typeof published === 'string' ? published : null, publisher: meta['og:site_name'] ?? r.displayLink ?? null, raw: r,
        };
      });
    },
  };
}

export function tavilyProvider(key: string, limit: number, fetchImpl: typeof fetch = fetch): SearchProvider {
  return {
    name: 'tavily', label: 'Tavily', limit, window: monthlyWindow,
    async search(query) {
      const res = await fetchImpl('https://api.tavily.com/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, max_results: 10, search_depth: 'basic', include_answer: false }),
      });
      if (res.status === 429 || res.status === 432 || res.status === 433) throw new QuotaError('Tavily reports the plan limit is reached');
      if (!res.ok) throw new Error(`Tavily search failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { results?: any[] };
      return (body.results ?? []).map((r) => ({
        url: String(r.url ?? ''), title: String(r.title ?? ''), excerpt: String(r.content ?? ''),
        published: typeof r.published_date === 'string' ? r.published_date : null, publisher: null, raw: r,
      }));
    },
  };
}

/** Configured providers in the chosen order. Google is left out once Google retires its API. */
export function makeSearchProviders(cfg: Config, now = new Date()): SearchProvider[] {
  const s = cfg.search;
  const out: SearchProvider[] = [];
  for (const name of s?.order ?? []) {
    if (name === 'brave' && s.braveKey && s.braveMonthlyLimit > 0) out.push(braveProvider(s.braveKey, s.braveMonthlyLimit));
    if (name === 'google' && s.googleKey && s.googleCx && s.googleDailyLimit > 0 && now < GOOGLE_CSE_SHUTDOWN) {
      out.push(googleProvider(s.googleKey, s.googleCx, s.googleDailyLimit));
    }
    if (name === 'tavily' && s.tavilyKey && s.tavilyMonthlyLimit > 0) out.push(tavilyProvider(s.tavilyKey, s.tavilyMonthlyLimit));
  }
  return out;
}

const when = (d: Date) => d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });

/** ISO date when the provider's value is a real, parseable date; otherwise null ("unknown"). */
export function parsePublished(v: string | null | undefined): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  if (d.getUTCFullYear() < 1990 || d.getTime() > Date.now() + 86400_000) return null;
  return d.toISOString().slice(0, 10);
}

export function toFinding(r: RawResult, orgId: string, queryId: string) {
  let host: string;
  try {
    const u = new URL(r.url);
    if (!/^https?:$/.test(u.protocol)) return null;
    host = u.hostname.replace(/^www\./, '');
  } catch { return null; }
  const excerpt = r.excerpt.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (!r.title.trim() || !excerpt) return null;
  return {
    org_id: orgId, query_id: queryId, url: r.url, publisher: (r.publisher || host).slice(0, 120),
    title: r.title.replace(/<[^>]+>/g, '').trim().slice(0, 300),
    published_on: parsePublished(r.published),
    // Short excerpt only, never the full page (spec §6.8).
    excerpt: excerpt.length > 580 ? `${excerpt.slice(0, 577)}...` : excerpt,
    raw_payload: r.raw as object,
  };
}

export async function runWebResearch(job: JobRow, deps: { db: Db; cfg: Config; providers?: SearchProvider[]; now?: Date }) {
  const { db } = deps;
  const now = deps.now ?? new Date();
  const q = must(await db.from('web_research_queries').select('*').eq('id', String(job.payload.query_id ?? '')).single(), 'load query') as
    { id: string; org_id: string; query_text: string };
  if (q.org_id !== job.org_id) throw new PermanentError('Query belongs to another organisation');
  const providers = deps.providers ?? makeSearchProviders(deps.cfg, now);
  if (!providers.length) {
    await db.from('web_research_queries').update({ status: 'failed', error: 'Web search is not configured on this worker' }).eq('id', q.id);
    throw new PermanentError('Web search is not configured: set BRAVE_SEARCH_API_KEY and/or GOOGLE_SEARCH_API_KEY with GOOGLE_SEARCH_ENGINE_ID on the worker.');
  }

  const spent: string[] = [];     // allowances used up, with when they come back
  const failed: string[] = [];    // other failures (network, 5xx)
  let used: SearchProvider | null = null;
  let results: RawResult[] = [];
  for (const p of providers) {
    const w = p.window(now);
    const claim = await db.rpc('claim_search_quota', { p_provider: p.name, p_period: w.period, p_limit: p.limit, p_resets_at: w.resetsAt.toISOString() });
    if (claim.error) throw new Error(`claim search quota: ${claim.error.message}`);
    if (claim.data !== true) { spent.push(`${p.label} until ${when(w.resetsAt)}`); continue; }
    try {
      results = await p.search(q.query_text);
      used = p;
      break;
    } catch (e) {
      if (e instanceof QuotaError) {
        await db.rpc('mark_search_quota_exhausted', { p_provider: p.name, p_period: w.period, p_reason: e.message });
        spent.push(`${p.label} until ${when(w.resetsAt)}`);
      } else {
        await db.rpc('release_search_quota', { p_provider: p.name, p_period: w.period });
        failed.push(`${p.label}: ${(e as Error).message}`);
      }
    }
  }

  if (!used) {
    // A transient failure is retried by the job queue; spent allowances are reported, not retried.
    if (failed.length) throw new Error(`Web search failed. ${failed.join('; ')}`);
    const notice = `Free web search allowance is used up (${spent.join('; ')}). Searching resumes then; archive recall still works.`;
    await db.from('web_research_queries').update({ status: 'quota_exhausted', error: notice, provider: null }).eq('id', q.id);
    await audit(db, q.org_id, 'web_research.quota_exhausted', 'web_research_query', q.id, { spent });
    return { findings: 0, quota_exhausted: true, notice };
  }

  const rows = results.map((r) => toFinding(r, q.org_id, q.id)).filter((x): x is NonNullable<typeof x> => x !== null);
  if (rows.length) must(await db.from('external_findings').insert(rows).select('id'), 'store findings');
  const notice = spent.length || failed.length
    ? `Results from ${used.label}. ${[...spent.map((x) => `Free allowance used up: ${x}.`), ...failed.map((x) => `Skipped ${x}.`)].join(' ')}`
    : null;
  await db.from('web_research_queries').update({ status: 'done', provider: used.name, error: null, notice }).eq('id', q.id);
  await audit(db, q.org_id, 'web_research.completed', 'web_research_query', q.id, { provider: used.name, findings: rows.length, fallback: !!notice });
  return { findings: rows.length, provider: used.name, notice };
}

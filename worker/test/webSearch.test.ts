import { describe, expect, it } from 'vitest';
import {
  braveProvider, googleProvider, makeSearchProviders, monthlyWindow, pacificDayWindow, QuotaError, runWebResearch, type SearchProvider,
} from '../src/jobs/webResearch.js';

const job = { id: 'j', org_id: 'o', kind: 'web_research', payload: { query_id: 'q' }, attempts: 1, max_attempts: 3, created_by: null } as any;
const hit = { url: 'https://gna.org.gh/a', title: 'Assembly announces delay', excerpt: 'The assembly said the road works slip.', published: '2026-11-28', raw: {} };

/** In-memory stand-in for the database: quota rows, query updates and inserted findings. */
function fakeDb(limits: Record<string, number> = {}) {
  const usage = new Map<string, { used: number; limit: number; exhausted: boolean }>();
  const updates: any[] = []; const inserted: any[] = [];
  const db: any = {
    from: (table: string) => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { id: 'q', org_id: 'o', query_text: 'Asafo Road drains' }, error: null }) }) }),
      update: (row: any) => ({ eq: async () => { updates.push(row); return { error: null }; } }),
      insert: (rows: any[]) => ({ select: async () => { inserted.push(...rows); return { data: rows.map((_, i) => ({ id: String(i) })), error: null }; } }),
      _t: table,
    }),
    rpc: async (fn: string, a: any) => {
      const k = `${a.p_provider}:${a.p_period}`;
      if (fn === 'claim_search_quota') {
        const u = usage.get(k) ?? { used: 0, limit: limits[a.p_provider] ?? a.p_limit, exhausted: false };
        usage.set(k, u);
        if (u.exhausted || u.used >= u.limit) return { data: false, error: null };
        u.used++; return { data: true, error: null };
      }
      if (fn === 'mark_search_quota_exhausted') { const u = usage.get(k)!; u.exhausted = true; u.used--; }
      if (fn === 'release_search_quota') { const u = usage.get(k)!; u.used--; }
      return { data: null, error: null };
    },
  };
  return { db, usage, updates, inserted };
}
const provider = (name: 'brave' | 'google', impl: () => Promise<any[]>, limit = 10): SearchProvider =>
  ({ name, label: name === 'brave' ? 'Brave' : 'Google', limit, window: monthlyWindow, search: impl });
const now = new Date('2026-11-30T10:00:00Z');

describe('web research on free quotas', () => {
  it('uses Brave first and records no notice when it answers', async () => {
    const f = fakeDb();
    const r = await runWebResearch(job, { db: f.db, cfg: {} as any, now, providers: [provider('brave', async () => [hit]), provider('google', async () => { throw new Error('not called'); })] });
    expect(r).toMatchObject({ provider: 'brave', findings: 1, notice: null });
    expect(f.usage.get('brave:2026-11')!.used).toBe(1);
  });

  it('falls back to Google when the Brave cap is reached, and says so', async () => {
    const f = fakeDb({ brave: 0 });
    const r = await runWebResearch(job, { db: f.db, cfg: {} as any, now, providers: [provider('brave', async () => [hit]), provider('google', async () => [hit])] });
    expect(r.provider).toBe('google');
    expect(r.notice).toMatch(/Results from Google\. Free allowance used up: Brave until 1 Dec/);
  });

  it('closes the period when the provider reports its quota is spent, and gives the unit back', async () => {
    const f = fakeDb();
    await runWebResearch(job, { db: f.db, cfg: {} as any, now, providers: [provider('brave', async () => { throw new QuotaError('spent'); }), provider('google', async () => [hit])] });
    expect(f.usage.get('brave:2026-11')).toMatchObject({ exhausted: true, used: 0 });
  });

  it('marks the query quota_exhausted with a clear notice when every allowance is spent', async () => {
    const f = fakeDb({ brave: 0, google: 0 });
    const r = await runWebResearch(job, { db: f.db, cfg: {} as any, now, providers: [provider('brave', async () => [hit]), provider('google', async () => [hit])] });
    expect(r).toMatchObject({ quota_exhausted: true, findings: 0 });
    expect(f.updates.at(-1)).toMatchObject({ status: 'quota_exhausted' });
    expect(f.updates.at(-1).error).toMatch(/^Free web search allowance is used up \(Brave until .*; Google until .*\)\. Searching resumes then/);
    expect(f.inserted).toHaveLength(0);
  });

  it('retries the job (throws) on a transient failure, releasing the claimed unit', async () => {
    const f = fakeDb();
    await expect(runWebResearch(job, { db: f.db, cfg: {} as any, now, providers: [provider('brave', async () => { throw new Error('ECONNRESET'); })] }))
      .rejects.toThrow(/Brave: ECONNRESET/);
    expect(f.usage.get('brave:2026-11')!.used).toBe(0);
  });
});

describe('provider responses', () => {
  const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  it('Brave: a 429 with the monthly window at zero is a spent quota', async () => {
    const p = braveProvider('k', 1000, res(429, '', { 'x-ratelimit-remaining': '0, 0' }) as any);
    await expect(p.search('x')).rejects.toBeInstanceOf(QuotaError);
  });
  it('Brave: a 402 is a spent credit', async () => {
    await expect(braveProvider('k', 1000, res(402, 'payment required') as any).search('x')).rejects.toBeInstanceOf(QuotaError);
  });
  it('Google: a 429 or a 403 quota error is a spent quota; the key never appears in errors', async () => {
    await expect(googleProvider('k', 'cx', 100, res(429, '{}') as any).search('x')).rejects.toBeInstanceOf(QuotaError);
    await expect(googleProvider('k', 'cx', 100, res(403, '{"error":{"errors":[{"reason":"dailyLimitExceeded"}],"message":"Quota exceeded"}}') as any).search('x')).rejects.toBeInstanceOf(QuotaError);
    await expect(googleProvider('SECRETKEY', 'cx', 100, res(400, 'bad key SECRETKEY') as any).search('x')).rejects.toThrow(/\*\*\*/);
  });
  it('Google: maps items with publisher and published time from page metadata', async () => {
    const p = googleProvider('k', 'cx', 100, res(200, { items: [{ link: 'https://citinewsroom.com/x', title: 'T', snippet: 'S', displayLink: 'citinewsroom.com',
      pagemap: { metatags: [{ 'og:site_name': 'Citi Newsroom', 'article:published_time': '2026-11-29T08:00:00Z' }] } }] }) as any);
    expect(await p.search('x')).toMatchObject([{ url: 'https://citinewsroom.com/x', publisher: 'Citi Newsroom', published: '2026-11-29T08:00:00Z' }]);
  });
});

describe('quota windows and configuration', () => {
  it('monthly windows reset on the 1st (UTC); Google days reset at midnight Pacific', () => {
    expect(monthlyWindow(now)).toEqual({ period: '2026-11', resetsAt: new Date('2026-12-01T00:00:00Z') });
    expect(pacificDayWindow(now)).toEqual({ period: '2026-11-30', resetsAt: new Date('2026-12-01T08:00:00Z') }); // PST
    expect(pacificDayWindow(new Date('2026-07-01T05:00:00Z'))).toEqual({ period: '2026-06-30', resetsAt: new Date('2026-07-01T07:00:00Z') }); // PDT
  });
  it('orders providers as configured and drops Google after its shutdown date', () => {
    const cfg = { search: { order: ['brave', 'google'], braveKey: 'b', braveMonthlyLimit: 1000, googleKey: 'g', googleCx: 'cx', googleDailyLimit: 100, tavilyMonthlyLimit: 0 } } as any;
    expect(makeSearchProviders(cfg, now).map((p) => p.name)).toEqual(['brave', 'google']);
    expect(makeSearchProviders(cfg, new Date('2027-01-02T00:00:00Z')).map((p) => p.name)).toEqual(['brave']);
    expect(makeSearchProviders({ search: { ...cfg.search, googleCx: undefined } } as any, now).map((p) => p.name)).toEqual(['brave']);
  });
});

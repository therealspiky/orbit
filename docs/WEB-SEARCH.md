# Web search on free allowances

The External research panel searches the web from the worker (never the browser), labels every result as an
outside source, and needs an editor to confirm a finding before it can be used. To keep costs at zero for the
pilot, Orb.IT uses free allowances only:

| Order | Provider | Free allowance | Resets | Orb.IT cap (default) |
|---|---|---|---|---|
| 1 | Brave Search API | $5 credit a month, about 1,000 searches | 1st of the month, UTC | `BRAVE_MONTHLY_LIMIT=1000` |
| 2 | Google Programmable Search | 100 searches a day | midnight Pacific (08:00 GMT, 07:00 GMT in summer) | `GOOGLE_DAILY_LIMIT=100` |

Brave goes first because it has the larger allowance and Google's API is being retired. Change the order with
`SEARCH_PROVIDERS` (for example `google,brave`).

## How the caps work

- Before each search the worker takes one unit from the provider's allowance in the database. At the cap it
  moves to the next provider, so Orb.IT never runs into paid usage on its own count.
- If a provider says its quota or credit is spent earlier than Orb.IT expected (for example searches made
  with the same key elsewhere), that provider is paused until its reset. The refused call is not counted.
- If a fallback answered, the results carry a note such as "Results from Google. Free allowance used up:
  Brave until 1 Dec, 00:00 UTC".
- When every allowance is used up, the search is marked "allowance used up" with the time each one comes back.
  Nothing is retried in a loop. Archive recall is unaffected.
- The panel shows how many free searches are left per provider.
- Network errors and provider outages are retried by the job queue as usual; they do not use up the allowance.

Keep the caps at or below the free allowance. If you use the same keys in another app, lower the caps to
leave room for it.

## Getting the keys

### Brave Search API

1. Sign up at https://api-dashboard.search.brave.com and subscribe to the Search plan.
2. Brave asks for a card. The monthly $5 credit covers about 1,000 searches; usage beyond it would be billed,
   which is why Orb.IT caps Brave at 1,000 a month by default.
3. Brave's terms tie the free credit to attributing Brave Search on your website or about page. Check the
   current terms when you sign up.
4. Create an API key and set `BRAVE_SEARCH_API_KEY` on the worker.

### Google Programmable Search (Custom Search JSON API)

Google closed this API to new customers and switches it off on **1 January 2027**. It only works if you already
have a Google Cloud project with the Custom Search API enabled. Orb.IT stops calling it on that date by itself.

1. In https://programmablesearchengine.google.com create a search engine set to search the entire web, and copy
   its Search engine ID into `GOOGLE_SEARCH_ENGINE_ID`.
2. In the Google Cloud console for a project that already has the Custom Search API enabled, create an API key
   (restrict it to the Custom Search API) and set `GOOGLE_SEARCH_API_KEY`.
3. Leave billing off on that project if you want Google to refuse, rather than charge, past 100 a day.

If neither key is set, the External panel says web search is not configured.

## After 1 January 2027

Brave alone gives about 1,000 searches a month. For more, either raise `BRAVE_MONTHLY_LIMIT` (paid at $5 per
1,000) or add `tavily` to `SEARCH_PROVIDERS` with `TAVILY_API_KEY` and `TAVILY_MONTHLY_LIMIT` set to its free
plan's allowance.

_Provider terms checked on 30 Nov 2026 from Brave's pricing page and Google's Custom Search JSON API overview.
They change; check before relying on them._

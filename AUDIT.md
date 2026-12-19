# Audit of the original MindCare-main (findings, verified in code)

The project was a single file, `index.html` (2,512 lines). No server, no `supabase/` folder, no package files.

| Question | Finding (original code) |
|---|---|
| Where is the keyword engine? | `index.html` ~L921–1190: `RX`/`TOPICS` regexes, `detect()`, `context()`, canned phrase tables `R` (fr/en/ar/dr), `pick()`, `compose()`, `localReply()`. Replies were assembled from fixed sentence pools per detected topic. |
| Why generic/repeated answers? | The engine was the **only** thing running. It reduces every message to a topic label (`sad`, `anxiety`, `other`…), then picks 2 canned sentences. Unmatched text → `other`. Questions/follow-ups have no meaning to it. The "no repeat" logic only rotates through a small finite pool. |
| Why was Gemini not connected? | `GEMINI_API_KEY = ""` and `BACKEND_ENDPOINT = ""` (L608–611), so `respond()` took the `!useApi` branch every time and returned `localReply()`. |
| Would it have worked with a key? | No. (1) Model `gemini-2.0-flash` was **shut down on 1 June 2026** (ai.google.dev/gemini-api/docs/deprecations; replacement `gemini-3.5-flash` or newer). (2) The key would have lived in browser JS. (3) `maxOutputTokens: 320` can be consumed by Gemini 3's default thinking, truncating or emptying replies. (4) `API_TIMEOUT_MS = 12000` is short for an LLM. |
| Silent fallbacks | `respond()`: `.catch(function () { return null; })` ("any failure falls back silently"); `callApi`: `if (!r.ok) throw 0` (status/body discarded); a model reply equal to one of the last 3 bot texts was **replaced** by the canned reply. Result: bad key, wrong model, quota, CORS, outage all looked like "normal" canned answers. |
| History / context | `var history = []` in memory only: lost on reload, never stored. Only `history.slice(-12)` would have been sent to an API. The local engine read history only to count repeated topics. |
| Supabase | Completely absent (no client, URL, schema, policies, function). Accounts were fake: `localStorage` users with SHA-256 + `Math.random()` salt, visible/forgeable in the browser; `USAGE_ENDPOINT`/`BILLING_ENDPOINT` were empty stubs. |

## What changed
See `SETUP.md` for architecture and setup. In short: keyword engine and silent fallbacks removed; chat → Supabase Edge Function → Gemini (`gemini-3.8-flash`, configurable); server-side system prompt and memory (30-message window + rolling summary); Postgres tables with RLS; Supabase Auth (anonymous or email); honest, translated error messages; previous conversation reloaded on page load.

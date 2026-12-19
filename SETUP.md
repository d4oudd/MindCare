# MindCare: AI + database setup

Everything below is **not yet done** for your project: the code is ready, but it needs *your* Supabase project and *your* Gemini key. Until then the chat shows an honest "not connected" message (it no longer fakes answers).

## Architecture

```
Browser (index.html)                 Supabase                                   Google
  public URL + publishable key  ──►  Auth (anonymous or email users)
  user JWT in Authorization     ──►  Edge Function  chat  ── GEMINI_API_KEY ──► Gemini generateContent
                                       │  verifies JWT, rate-limits, loads memory, builds the system prompt
                                       ▼
                                     Postgres: conversations, messages   (RLS: owner can only read/delete)
```

* The Gemini key and the system prompt exist **only** on the server. The browser sends `{conversation_id, message, ui_lang}` and nothing else, so it cannot inject prompts or fake history.
* Only the Edge Function writes messages (secret key). Browsers can only read/delete their own rows (RLS).

## 1. Create the project and get your values
1. https://supabase.com → **New project**.
2. **Project Settings → API**: copy the **Project URL** and the **publishable key** (`sb_publishable_…`, or the legacy `anon` key). These two are public.
3. https://aistudio.google.com/apikey → create a **Gemini API key** (secret).

## 2. Authentication settings (Dashboard → Authentication)
* **Sign In / Providers → Allow anonymous sign-ins: ON.** Visitors chat without signing up (their conversation is private to their anonymous session). If you keep it OFF, the site asks people to log in before chatting.
* **Email provider ON.** "Confirm email" may stay ON: signup then tells the person to confirm their email, then log in.
* Recommended for anonymous sign-ins: enable **CAPTCHA** (Auth → Attack Protection) and clean up old anonymous users from time to time.

## 3. Deploy the database and the function
```bash
npm i -g supabase            # or: brew install supabase/tap/supabase
supabase login
cd MindCare-main
supabase link --project-ref <your-project-ref>      # ref = the xxxx in https://xxxx.supabase.co
supabase db push                                    # creates tables + RLS (supabase/migrations)
supabase secrets set GEMINI_API_KEY=<your gemini key>
supabase functions deploy chat
```
Optional settings (model, limits, allowed origin): see `.env.example`, then `supabase secrets set --env-file .env`.

## 4. Point the website at your project
In `index.html`, find the block **AI + DATABASE CONFIGURATION** and fill in:
```js
var SUPABASE_URL = "https://<your-project-ref>.supabase.co";
var SUPABASE_ANON_KEY = "sb_publishable_...";
```
Then host `index.html` anywhere (Netlify, Vercel, GitHub Pages, …). Set `ALLOWED_ORIGINS` to that URL for extra protection.

## 5. Check it works
```bash
curl -i https://<ref>.supabase.co/functions/v1/chat -H "apikey: <publishable key>" -H "Content-Type: application/json" -d '{"message":"hi"}'
# expect 401 (no user JWT): proves the function is protected. Real calls are made by the site.
supabase functions logs chat     # Gemini errors (bad key, wrong model, quota) are logged here
```
In the site: send a message, reload the page: the conversation comes back. In **Table Editor** you should see rows in `conversations` and `messages`; with RLS on, each user sees only their own.

## Changing the AI model / provider
* Model: `supabase secrets set GEMINI_MODEL=<model id>` (no redeploy needed). Default is `gemini-3.8-flash`; check https://ai.google.dev/gemini-api/docs/deprecations for retired models. (`gemini-2.0-flash`, the old default in this project, was shut down on 1 June 2026.)
* Other provider: only `supabase/functions/chat/gemini.ts` talks to the LLM (one `generate()` function). Replace its body, keep the signature.

## Local development
```bash
supabase start
supabase functions serve chat --env-file .env
deno test supabase/functions/chat/handler_test.ts     # 11 tests, no network or credentials needed
```
For a local project use `http://127.0.0.1:54321` and the local publishable/anon key printed by `supabase start`.

## Things to know
* **Signing up from an anonymous chat starts a fresh history** (the account is a new user). Conversations are tied to the identity that created them.
* **Privacy:** conversations about mental health are sensitive personal data. Before launch, add a privacy notice/consent for storing them, a way for users to delete their data (RLS already allows users to delete their own rows), and review the legal requirements for your users (e.g. Morocco's Law 09-08, GDPR for EU users).
* The built-in crisis message (emergency numbers) is shown only if the server cannot answer **and** the person's text looks like a crisis. Normal replies always come from the model.
* Browser-only demo accounts (`localStorage`) are used only while `SUPABASE_URL` is empty. They are not real authentication.

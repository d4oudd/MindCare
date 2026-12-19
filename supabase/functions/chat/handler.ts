import { generate, GeminiError, type GeminiTurn } from "./gemini.ts";
import { buildSystemPrompt, isUiLang, openingsOf, SUMMARY_PROMPT, type UiLang } from "./prompt.ts";

export interface Msg { id: number; role: "user" | "assistant"; content: string }
export interface Conv { id: string; title: string; summary: string; summary_upto: number }

/** Persistence port. index.ts implements it with Supabase; tests implement it in memory. */
export interface Store {
  getConversation(userId: string, id: string): Promise<Conv | null>;
  createConversation(userId: string, title: string, lang?: UiLang): Promise<Conv>;
  recentMessages(conversationId: string, limit: number): Promise<Msg[]>;       // chronological
  countUserMessagesSince(userId: string, sinceIso: string): Promise<number>;
  saveExchange(userId: string, conversationId: string, userText: string, reply: string): Promise<void>;
  messagesToFold(conversationId: string, afterId: number, beforeId: number, limit: number): Promise<Msg[]>;
  saveSummary(conversationId: string, summary: string, uptoId: number): Promise<void>;
}

export interface Deps {
  env: (k: string) => string | undefined;
  /** Verifies the bearer token with Supabase Auth and returns the user id, or null. */
  verifyUser: (jwt: string) => Promise<string | null>;
  store: Store;
  fetchImpl?: typeof fetch;
  /** Run work after the response is sent (EdgeRuntime.waitUntil on Supabase). */
  background?: (p: Promise<unknown>) => void;
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(+v) && +v > 0 ? +v : d);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createHandler(deps: Deps) {
  const { env, store } = deps;

  function corsHeaders(req: Request): Record<string, string> {
    const allowed = (env("ALLOWED_ORIGINS") ?? "*").split(",").map((s) => s.trim()).filter(Boolean);
    const origin = req.headers.get("origin") ?? "";
    const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : allowed[0] ?? "";
    return {
      "Access-Control-Allow-Origin": allow,
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
  }

  return async function handle(req: Request): Promise<Response> {
    const cors = corsHeaders(req);
    const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", ...extra } });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

    // ---- 1. Authenticate (never trust a client-supplied user id) ----
    const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const userId = jwt ? await deps.verifyUser(jwt).catch(() => null) : null;
    if (!userId) return json(401, { error: "unauthorized" });

    // ---- 2. Validate input ----
    // deno-lint-ignore no-explicit-any
    let body: any;
    try { body = await req.json(); } catch { return json(400, { error: "bad_request", detail: "invalid JSON" }); }
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    const maxChars = num(env("MAX_MESSAGE_CHARS"), 2000);
    if (!message) return json(400, { error: "bad_request", detail: "empty message" });
    if (message.length > maxChars) return json(400, { error: "message_too_long", max: maxChars });
    const convId = body?.conversation_id ?? null;
    if (convId !== null && (typeof convId !== "string" || !UUID.test(convId))) return json(400, { error: "bad_request", detail: "conversation_id" });
    const uiLang: UiLang | undefined = isUiLang(body?.ui_lang) ? body.ui_lang : undefined;

    const apiKey = env("GEMINI_API_KEY");
    if (!apiKey) {
      console.error("[chat] GEMINI_API_KEY secret is not set");
      return json(503, { error: "ai_not_configured" });
    }

    // ---- 3. Rate limit per user (cost / abuse protection) ----
    const per10 = num(env("RATE_LIMIT_PER_10MIN"), 20), perDay = num(env("RATE_LIMIT_PER_DAY"), 300);
    const now = Date.now();
    const [n10, nDay] = await Promise.all([
      store.countUserMessagesSince(userId, new Date(now - 10 * 60_000).toISOString()),
      store.countUserMessagesSince(userId, new Date(now - 24 * 3600_000).toISOString()),
    ]);
    if (n10 >= per10) return json(429, { error: "rate_limited", retry_after: 60 }, { "Retry-After": "60" });
    if (nDay >= perDay) return json(429, { error: "rate_limited", retry_after: 3600 }, { "Retry-After": "3600" });

    // ---- 4. Load conversation + recent history (server-side memory: the client is NOT trusted for history) ----
    let conv: Conv;
    if (convId) {
      const found = await store.getConversation(userId, convId);
      if (!found) return json(404, { error: "conversation_not_found" });
      conv = found;
    } else {
      conv = { id: "", title: message.slice(0, 60), summary: "", summary_upto: 0 }; // created only after a successful reply
    }
    const historyLimit = num(env("HISTORY_MESSAGES"), 30);
    const history = conv.id ? await store.recentMessages(conv.id, historyLimit) : [];

    // ---- 5. Build the model input ----
    const system = buildSystemPrompt({
      uiLang,
      summary: conv.summary,
      recentOpenings: openingsOf(history.filter((m) => m.role === "assistant").slice(-6).map((m) => m.content)),
    });
    let contents = toContents([...history, { role: "user" as const, content: message }]);
    const budget = num(env("MAX_CONTEXT_CHARS"), 24000);
    while (contents.length > 1 && contents.reduce((n, c) => n + c.parts[0].text.length, 0) > budget) {
      contents = dropLeadingModelTurns(contents.slice(1));
    }

    // ---- 6. Call Gemini. Failures are reported to the client, never replaced by canned text ----
    const model = env("GEMINI_MODEL") ?? "gemini-3.8-flash";
    const baseUrl = env("GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com";
    const callOpts = {
      apiKey, model, baseUrl,
      temperature: env("GEMINI_TEMPERATURE") ? +env("GEMINI_TEMPERATURE")! : undefined,
      thinkingLevel: (env("GEMINI_THINKING_LEVEL") ?? "low") === "off" ? "" : (env("GEMINI_THINKING_LEVEL") ?? "low"),
      fetchImpl: deps.fetchImpl,
    };
    let reply: string;
    try {
      reply = await generate({
        ...callOpts, system, contents,
        maxOutputTokens: num(env("GEMINI_MAX_OUTPUT_TOKENS"), 1024),
        timeoutMs: num(env("GEMINI_TIMEOUT_MS"), 25000),
      });
    } catch (e) {
      const err = e instanceof GeminiError ? e : new GeminiError("upstream", String(e));
      console.error(`[chat] gemini ${err.kind} status=${err.status ?? "-"} model=${model}: ${err.message}`);
      const debug = env("DEBUG_ERRORS") === "true" ? { detail: err.message } : {};
      if (err.kind === "blocked") return json(422, { error: "blocked", ...debug });
      if (err.kind === "config") return json(502, { error: "ai_config", ...debug });
      if (err.kind === "quota") return json(429, { error: "ai_quota_exceeded", ...debug });
      if (err.kind === "timeout") return json(504, { error: "ai_timeout", ...debug });
     return json(502, { error: "ai_unavailable", ...debug });
    }

    // ---- 7. Persist (only after a good reply, so history never contains an unanswered turn) ----
    let persisted = true;
    try {
      if (!conv.id) conv = await store.createConversation(userId, conv.title, uiLang);
      await store.saveExchange(userId, conv.id, message, reply);
    } catch (e) {
      persisted = false;
      console.error("[chat] persist failed:", (e as Error)?.message ?? e);
    }

    // ---- 8. Roll older messages into the long-term summary, after responding ----
    if (persisted && history.length >= historyLimit && deps.background) {
      deps.background(foldSummary(conv, history[0].id, callOpts).catch((e) => console.error("[chat] summary failed:", e?.message ?? e)));
    }

    return json(200, { reply, conversation_id: persisted ? conv.id : (convId ?? null), persisted, model });
  };

  async function foldSummary(conv: Conv, windowFirstId: number, callOpts: Record<string, unknown>) {
    const old = await store.messagesToFold(conv.id, conv.summary_upto, windowFirstId, 60);
    if (old.length < 10) return; // fold in batches, not on every turn
    const transcript = old.map((m) => `${m.role === "user" ? "PERSON" : "COMPANION"}: ${m.content}`).join("\n");
    const text = await generate({
      ...(callOpts as Omit<Parameters<typeof generate>[0], "system" | "contents" | "maxOutputTokens" | "timeoutMs">),
      system: SUMMARY_PROMPT,
      contents: [{ role: "user", parts: [{ text: `EXISTING NOTES:\n${conv.summary || "(none)"}\n\nNEW MESSAGES:\n${transcript}` }] }],
      maxOutputTokens: 700,
      timeoutMs: 30000,
    });
    await store.saveSummary(conv.id, text.slice(0, 3500), old[old.length - 1].id);
  }
}

/** Gemini wants alternating turns that start with "user". */
export function toContents(msgs: { role: "user" | "assistant"; content: string }[]): GeminiTurn[] {
  const out: GeminiTurn[] = [];
  for (const m of msgs) {
    const role = m.role === "user" ? "user" : "model";
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts[0].text += "\n\n" + m.content;
    else out.push({ role, parts: [{ text: m.content }] });
  }
  return dropLeadingModelTurns(out);
}
function dropLeadingModelTurns(c: GeminiTurn[]): GeminiTurn[] {
  let i = 0;
  while (i < c.length - 1 && c[i].role !== "user") i++;
  return c.slice(i);
}

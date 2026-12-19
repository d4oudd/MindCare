// Supabase Edge Function: POST /functions/v1/chat
// Request  (Authorization: Bearer <user JWT>, apikey: <publishable/anon key>):
//   { "conversation_id": "<uuid> | null", "message": "text", "ui_lang": "fr|ar|en|dr" }
// Response: { reply, conversation_id, persisted, model }   or   { error: "<code>" } with a non-2xx status.
//
// Secrets (never in the browser):  supabase secrets set GEMINI_API_KEY=...
import { createClient } from "npm:@supabase/supabase-js@2";
import { type Conv, createHandler, type Msg, type Store } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL")!;

function secretKey(): string {
  // New projects expose SUPABASE_SECRET_KEYS ({"default":"sb_secret_..."}); older ones only the legacy service_role key.
  try {
    const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}")?.default;
    if (k) return k;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}

// Privileged client: bypasses RLS, so EVERY query below is explicitly scoped by the verified user id.
const admin = createClient(url, secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });

const must = <T>(r: { data: T | null; error: { message: string } | null }): T => {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
};

const store: Store = {
  async getConversation(userId, id) {
    const r = await admin.from("conversations").select("id,title,summary,summary_upto").eq("id", id).eq("user_id", userId).maybeSingle();
    return must(r) as Conv | null;
  },
  async createConversation(userId, title, lang) {
    const r = await admin.from("conversations").insert({ user_id: userId, title, lang: lang ?? null }).select("id,title,summary,summary_upto").single();
    return must(r) as Conv;
  },
  async recentMessages(conversationId, limit) {
    const r = await admin.from("messages").select("id,role,content").eq("conversation_id", conversationId).order("id", { ascending: false }).limit(limit);
    return (must(r) as Msg[]).reverse();
  },
  async countUserMessagesSince(userId, sinceIso) {
    const r = await admin.from("messages").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("role", "user").gte("created_at", sinceIso);
    if (r.error) throw new Error(r.error.message);
    return r.count ?? 0;
  },
  async saveExchange(userId, conversationId, userText, reply) {
    const t = Date.now(); // explicit, distinct timestamps keep the pair ordered
    must(await admin.from("messages").insert([
      { conversation_id: conversationId, user_id: userId, role: "user", content: userText, created_at: new Date(t).toISOString() },
      { conversation_id: conversationId, user_id: userId, role: "assistant", content: reply, created_at: new Date(t + 1).toISOString() },
    ]).select("id"));
    must(await admin.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId).eq("user_id", userId).select("id"));
  },
  async messagesToFold(conversationId, afterId, beforeId, limit) {
    const r = await admin.from("messages").select("id,role,content").eq("conversation_id", conversationId).gt("id", afterId).lt("id", beforeId).order("id", { ascending: true }).limit(limit);
    return must(r) as Msg[];
  },
  async saveSummary(conversationId, summary, uptoId) {
    must(await admin.from("conversations").update({ summary, summary_upto: uptoId }).eq("id", conversationId).select("id"));
  },
};

const handler = createHandler({
  env: (k) => Deno.env.get(k),
  store,
  // Validates the signature and expiry of the user's JWT against Supabase Auth.
  async verifyUser(jwt) {
    const { data, error } = await admin.auth.getUser(jwt);
    return error || !data?.user ? null : data.user.id;
  },
  // deno-lint-ignore no-explicit-any
  background: (p) => { const rt = (globalThis as any).EdgeRuntime; if (rt?.waitUntil) rt.waitUntil(p); },
});

Deno.serve(handler);

// Minimal Gemini client for the generateContent REST method.
// Verified against ai.google.dev: POST {base}/v1beta/models/{model}:generateContent with the `x-goog-api-key` header.
// Provider/model are configuration, not code: see GEMINI_MODEL / GEMINI_BASE_URL in handler.ts.

export interface GeminiTurn {
  role: "user" | "model";
  parts: { text: string }[];
}

export interface GeminiOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  system: string;
  contents: GeminiTurn[];
  maxOutputTokens: number;
  temperature?: number;
  /** "minimal" | "low" | "medium" | "high" for Gemini 3.x. Empty = leave the model default. */
  thinkingLevel?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** kind: blocked = safety filter; config = bad key / model / quota setup; upstream = Gemini outage or overload;
 *  timeout; empty = no text came back; network. */
export class GeminiError extends Error {
  constructor(
    public kind: "blocked" | "config" | "quota" | "upstream" | "timeout" | "empty" | "network",
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

// The four adjustable harm categories. Wellbeing conversations legitimately discuss self-harm, abuse and death,
// so we only block the highest-probability harmful content and let the system prompt handle safety behaviour.
const SAFETY_SETTINGS = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
].map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" }));

const RETRYABLE = new Set([500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function buildBody(o: GeminiOptions, withThinking: boolean) {
  const generationConfig: Record<string, unknown> = { maxOutputTokens: o.maxOutputTokens };
  if (typeof o.temperature === "number") generationConfig.temperature = o.temperature;
  if (withThinking && o.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: o.thinkingLevel };
  return {
    systemInstruction: { parts: [{ text: o.system }] },
    contents: o.contents,
    generationConfig,
    safetySettings: SAFETY_SETTINGS,
  };
}

// deno-lint-ignore no-explicit-any
function extractText(j: any): string {
  if (j?.promptFeedback?.blockReason) throw new GeminiError("blocked", `prompt blocked: ${j.promptFeedback.blockReason}`);
  const cand = j?.candidates?.[0];
  // deno-lint-ignore no-explicit-any
  const text = (cand?.content?.parts ?? []).filter((p: any) => typeof p?.text === "string" && !p.thought)
    // deno-lint-ignore no-explicit-any
    .map((p: any) => p.text).join("").trim();
  if (text) return text;
  const reason = String(cand?.finishReason ?? "none");
  if (/SAFETY|PROHIBITED|BLOCKLIST|SPII|IMAGE_SAFETY/.test(reason)) throw new GeminiError("blocked", `finishReason ${reason}`);
  throw new GeminiError("empty", `no text returned (finishReason ${reason})`);
}

export async function generate(o: GeminiOptions): Promise<string> {
  const f = o.fetchImpl ?? fetch;
  const model = o.model.replace(/^models\//, "");
  const url = `${o.baseUrl.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let withThinking = true;
  let lastErr: GeminiError | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(500 * attempt);
    let res: Response;
    try {
      res = await f(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": o.apiKey },
        body: JSON.stringify(buildBody(o, withThinking)),
        signal: AbortSignal.timeout(o.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
      lastErr = new GeminiError(timedOut ? "timeout" : "network", String((e as Error)?.message ?? e));
      continue; // retry network errors / timeouts
    }

    if (res.ok) return extractText(await res.json());

    const body = (await res.text().catch(() => "")).slice(0, 600);
    if (res.status === 429) {
  throw new GeminiError("quota", `HTTP 429: ${body}`, 429);
}
    if (res.status === 400 && withThinking && o.thinkingLevel && /think/i.test(body)) {
      withThinking = false; // this model does not accept thinkingLevel: retry once without it
      attempt--;
      continue;
    }
    if (RETRYABLE.has(res.status)) {
      lastErr = new GeminiError("upstream", `HTTP ${res.status}: ${body}`, res.status);
      continue;
    }
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
      throw new GeminiError("config", `HTTP ${res.status}: ${body}`, res.status); // bad key, model id, or request
    }
    throw new GeminiError("upstream", `HTTP ${res.status}: ${body}`, res.status);
  }
  throw lastErr ?? new GeminiError("upstream", "unknown error");
}

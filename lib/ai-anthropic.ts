// Direct Anthropic route for "anthropic/…" models (official SDK).
//
// Why it exists: the Claude plan's monthly API credit is only spent on the
// Anthropic API, not on OpenRouter. lib/ai.ts sends "anthropic/…" models here
// when ANTHROPIC_API_KEY is set and falls back to OpenRouter when this route
// fails (credit used up, key revoked, outage), so nothing stops working.
//
// Differences from the OpenAI-compatible route that this file absorbs:
//   • No response_format: the prompts already ask for JSON, and lib/ai.ts
//     parses loosely and retries once on a non-JSON answer.
//   • Thinking is on by default and counts against max_tokens, so the caller's
//     visible-output budget gets headroom on top (THINKING_HEADROOM).
//   • The API does not report cost; it is computed from usage × list price so
//     the Kariyer daily cap and /ders/aiview keep working.
//
// The two calls with no chat/completions twin (PDF reading, schema extraction) have
// their own fallback since 15.12.2026: OpenRouter's Anthropic-compatible Messages
// endpoint, reached with the same SDK (claudePdfOku, claudeSemaliJson below).

import Anthropic from "@anthropic-ai/sdk";
import type { ChatMesaj } from "./ai";

/** USD per 1M tokens (list prices, 2026-12). Unknown model -> BILINMEYEN_FIYAT. */
const FIYAT: Record<string, { girdi: number; cikti: number; okuma?: number }> = {
  "claude-fable-5-2": { girdi: 8, cikti: 40, okuma: 0.2 },
  "claude-opus-5-6": { girdi: 4, cikti: 20, okuma: 0.2 },
  "claude-sonnet-5-6": { girdi: 2, cikti: 10, okuma: 0.1 },
  // The 5.5 models stay listed: a refusal fallback can be answered by them
  "claude-opus-5-5": { girdi: 4, cikti: 20, okuma: 0.2 },
  "claude-sonnet-5-5": { girdi: 2, cikti: 10, okuma: 0.1 },
  "claude-haiku-5-5": { girdi: 0.1, cikti: 0.5 },
};
/** Cache reads without a listed price are estimated at 0.1x the input price */
const OKUMA_CARPANI = 0.1;
/** Used for a model missing from FIYAT: the most expensive listed one, so the cap errs high */
const BILINMEYEN_FIYAT = { girdi: 8, cikti: 40, okuma: 0.2 };
/** 5-minute cache writes cost 1.25× the input price */
const YAZMA_CARPANI = 1.25;
/** Room for thinking tokens above the caller's output budget */
const THINKING_HEADROOM = 16_000;

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
/**
 * Sonnet 5.6 runs at "medium" when no effort is sent; Sonnet 5.5 ran at "high". A call
 * that leaves effort out (Kariyer scoring) keeps the level it was measured at.
 */
const varsayilanEffort = (model: string): Effort | undefined => (model.startsWith("claude-sonnet-5-6") ? "high" : undefined);

export const anthropicAcikMi = () => !!process.env.ANTHROPIC_API_KEY?.trim();

/** "anthropic/claude-sonnet-5.5" (OpenRouter slug) -> "claude-sonnet-5-5" (API id) */
export const anthropicModelKimligi = (slug: string) => slug.replace(/^anthropic\//, "").replace(/\./g, "-");

let istemci: Anthropic | null = null;
const istemciyiAl = () => (istemci ??= new Anthropic({ maxRetries: 0 }));

/** Thrown for failures where trying OpenRouter is the right next step */
export class AnthropicYoluHatasi extends Error {
  /** true: do not try this route again for a while (no credit, bad key, no access) */
  constructor(
    mesaj: string,
    readonly kalici: boolean,
    /** What the failed attempt still cost (a refusal or an answer with no text is billed) */
    readonly maliyetUsd = 0,
    /**
     * The route failed, not the request (no credit, bad key, 429, 5xx, network): the same
     * request is worth sending over the other route. Never set for a billed failure, a
     * timeout or a request the API refused as such
     */
    readonly yedeklenir = false,
  ) {
    super(mesaj);
  }
}

/** Which API answers a call: Anthropic directly, or OpenRouter's Anthropic-compatible endpoint */
type Yol = "anthropic" | "openrouter";
const YOL_ADI: Record<Yol, string> = { anthropic: "Anthropic", openrouter: "OpenRouter" };
/** The SDK appends /v1/messages itself */
const OPENROUTER_TABANI = "https://openrouter.ai/api";
/** The OpenRouter key the chat route already uses (lib/ai.ts AI_API_KEY) can serve as the fallback */
export const yedekYolAcikMi = () => !!process.env.AI_API_KEY?.trim() && /(^|[/.])openrouter\.ai(\/|$)/i.test(process.env.AI_BASE_URL ?? "");
/** PDF reading and schema extraction can run: either route is configured */
export const claudeYoluAcikMi = () => anthropicAcikMi() || yedekYolAcikMi();
let yedekIstemci: Anthropic | null = null;
const yedekIstemciyiAl = () => (yedekIstemci ??= new Anthropic({ baseURL: OPENROUTER_TABANI, apiKey: process.env.AI_API_KEY, maxRetries: 0 }));

/** A thrown SDK error as the route error the callers expect */
function yolHatasi(e: unknown, yol: Yol): AnthropicYoluHatasi {
  const ad = YOL_ADI[yol];
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return new AnthropicYoluHatasi(`${ad} anahtarı reddedildi (${e.status})`, true, 0, true);
  }
  // Our own deadline (the abort signal) and the SDK's timeout: the request ran too long,
  // sending it again elsewhere would only double the wait
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) {
    return new AnthropicYoluHatasi(`${ad} zaman aşımı: ${e.message.slice(0, 160)}`, false);
  }
  if (e instanceof Anthropic.APIError) {
    // 402 billing_error, or a 400 saying the credit balance is too low
    const kredi = e.status === 402 || e.type === "billing_error" || /credit balance|insufficient credits/i.test(e.message);
    const yolSorunu = kredi || e.status === undefined || e.status === 429 || e.status >= 500;
    return new AnthropicYoluHatasi(`${ad} ${e.status ?? "bağlantı"}: ${e.message.slice(0, 200)}`, kredi, 0, yolSorunu);
  }
  const mesaj = (e as Error)?.message ?? String(e);
  return new AnthropicYoluHatasi(`${ad} yoluna ulaşılamadı: ${mesaj}`, false, 0, !/abort|timed? ?out/i.test(mesaj));
}

/** After a credit/key failure the direct route is skipped until this time (as lib/ai.ts does for chat) */
let dogrudanAraSonu = 0;
const DOGRUDAN_ARA_MS = 30 * 60_000;

/** Direct route first; a route failure (never a billed or refused request) goes to OpenRouter */
async function yedekli<T>(cagri: (yol: Yol) => Promise<T>): Promise<T> {
  if (anthropicAcikMi() && Date.now() >= dogrudanAraSonu) {
    try {
      return await cagri("anthropic");
    } catch (e) {
      if (!(e instanceof AnthropicYoluHatasi) || !e.yedeklenir || !yedekYolAcikMi()) throw e;
      if (e.kalici) dogrudanAraSonu = Date.now() + DOGRUDAN_ARA_MS;
      console.warn(`[ai] ${e.message} - OpenRouter'a dönülüyor${e.kalici ? " (30 dk)" : ""}`);
    }
  } else if (!yedekYolAcikMi()) {
    throw new AnthropicYoluHatasi(anthropicAcikMi() ? "Anthropic yolu duraklatıldı, OpenRouter yedeği tanımlı değil" : "ANTHROPIC_API_KEY tanımlı değil", true);
  }
  return cagri("openrouter");
}

export interface AnthropicSonucu {
  icerik: string;
  girdiToken: number;
  ciktiToken: number;
  onbellekToken: number;
  maliyetUsd: number;
  /** The model that answered (differs from the request after a refusal fallback) */
  model: string;
}

function mesajlariCevir(mesajlar: ChatMesaj[]) {
  const system: Anthropic.Beta.BetaTextBlockParam[] = [];
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of mesajlar) {
    const parcalar: Anthropic.Beta.BetaTextBlockParam[] =
      typeof m.content === "string"
        ? m.content.trim()
          ? [{ type: "text", text: m.content }]
          : []
        : m.content
            // The API rejects empty text blocks (and a cache mark on one)
            .filter((p) => p.text.trim())
            .map((p) => ({ type: "text", text: p.text, ...(p.cache_control ? { cache_control: p.cache_control } : {}) }));
    if (!parcalar.length) continue;
    if (m.role === "system") system.push(...parcalar);
    else messages.push({ role: m.role, content: parcalar });
  }
  // The system prompt repeats across calls (Kariyer scores hundreds of ads with the
  // same one), so it is the cache boundary unless the caller already marked one.
  // A prompt below the model's minimum cacheable length is simply not cached.
  const isaretli = mesajlar.some((m) => typeof m.content !== "string" && m.content.some((p) => p.cache_control));
  const son = system[system.length - 1];
  if (!isaretli && son) system[system.length - 1] = { ...son, cache_control: { type: "ephemeral" } };
  return { system, messages };
}

/** USD for one response, from usage × list price (the API does not report cost) */
function maliyetHesapla(
  cevapModeli: string,
  istenenModel: string,
  u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null },
): number {
  // OpenRouter bills what it reports (usage.cost); the direct API reports none
  const bildirilen = Number((u as { cost?: unknown }).cost);
  if (Number.isFinite(bildirilen) && bildirilen > 0) return bildirilen;
  const okuma = u.cache_read_input_tokens ?? 0;
  const yazma = u.cache_creation_input_tokens ?? 0;
  // OpenRouter names models by slug ("anthropic/claude-opus-5.5"); the table has API ids
  let fiyat = FIYAT[anthropicModelKimligi(cevapModeli)] ?? FIYAT[anthropicModelKimligi(istenenModel)];
  if (!fiyat) {
    // The Kariyer daily cap counts this number; an unpriced model must not read as free.
    fiyat = BILINMEYEN_FIYAT;
    console.warn(`[ai] ${cevapModeli} fiyat tablosunda yok; maliyet en pahalı modelden tahmin ediliyor`);
  }
  return (
    (u.input_tokens * fiyat.girdi +
      yazma * fiyat.girdi * YAZMA_CARPANI +
      okuma * (fiyat.okuma ?? fiyat.girdi * OKUMA_CARPANI) +
      u.output_tokens * fiyat.cikti) /
    1_000_000
  );
}

/** Same as the API's PDF limit leaves room for the rest of the request (32 MB per request) */
const PDF_EN_BUYUK_BAYT = 20 * 1024 * 1024;

/**
 * Reads a PDF with Claude (base64 `document` block) and returns its text as the
 * model transcribed it. For scanned announcements whose PDF has no text layer:
 * the model reads the page images. One route per call (claudePdfOku adds the fallback);
 * throws AnthropicYoluHatasi on any failure so the caller can keep its old note.
 */
export async function anthropicPdfOku(secenek: {
  /** Default: the direct Anthropic API */
  yol?: Yol;
  /** OpenRouter-style slug, e.g. "anthropic/claude-sonnet-5.5" */
  model: string;
  pdf: Uint8Array;
  /**
   * What `pdf` holds. Default "application/pdf" (a `document` block); an image type sends
   * the same bytes as an `image` block (a scanned announcement published as .jpg/.png)
   */
  ortam?: "application/pdf" | "image/jpeg" | "image/png";
  /** What to do with the document (the instruction text block after it) */
  talimat: string;
  /** Visible-output budget (thinking headroom is added on top); default 24_000 */
  maxTokens?: number;
  timeoutMs?: number;
  effort?: Effort;
}): Promise<{
  metin: string;
  maliyetUsd: number;
  model: string;
  /** true when the output budget ran out (stop_reason "max_tokens"): the transcript stops mid-document */
  kesik: boolean;
  stopReason: string | null;
}> {
  const yol = secenek.yol ?? "anthropic";
  const ad = YOL_ADI[yol];
  if (yol === "anthropic" && !anthropicAcikMi()) throw new AnthropicYoluHatasi("ANTHROPIC_API_KEY tanımlı değil", true);
  if (secenek.pdf.byteLength > PDF_EN_BUYUK_BAYT) throw new AnthropicYoluHatasi(`PDF çok büyük (${Math.round(secenek.pdf.byteLength / 1048576)} MB)`, false);
  // OpenRouter takes the slug as it is
  const model = yol === "anthropic" ? anthropicModelKimligi(secenek.model) : secenek.model;
  const timeoutMs = secenek.timeoutMs ?? 180_000;
  const kesici = new AbortController();
  const sayac = setTimeout(() => kesici.abort(), timeoutMs);
  const veri = Buffer.from(secenek.pdf).toString("base64");
  const dosya =
    secenek.ortam && secenek.ortam !== "application/pdf"
      ? { type: "image" as const, source: { type: "base64" as const, media_type: secenek.ortam, data: veri } }
      : { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: veri } };
  let cevap: Anthropic.Beta.BetaMessage;
  try {
    cevap = await (yol === "anthropic" ? istemciyiAl() : yedekIstemciyiAl())
      .beta.messages.stream(
        {
          model,
          max_tokens: (secenek.maxTokens ?? 24_000) + THINKING_HEADROOM,
          messages: [
            {
              role: "user",
              content: [
                // Document first, instruction after it (recommended order for PDF input)
                dosya,
                { type: "text", text: secenek.talimat },
              ],
            },
          ],
          ...((secenek.effort ?? varsayilanEffort(anthropicModelKimligi(secenek.model))) ? { output_config: { effort: secenek.effort ?? varsayilanEffort(anthropicModelKimligi(secenek.model)) } } : {}),
          // Anthropic's own server-side fallback; OpenRouter's "fallbacks" is another thing
          ...(yol === "anthropic" ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        },
        { timeout: timeoutMs, signal: kesici.signal },
      )
      .finalMessage();
  } catch (e) {
    throw yolHatasi(e, yol);
  } finally {
    clearTimeout(sayac);
  }
  const maliyetUsd = maliyetHesapla(cevap.model, model, cevap.usage);
  if (cevap.stop_reason === "refusal") throw new AnthropicYoluHatasi(`${ad} PDF okumayı reddetti (refusal)`, false, maliyetUsd);
  const metin = cevap.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!metin) throw new AnthropicYoluHatasi(`PDF okuması boş döndü (stop_reason: ${cevap.stop_reason})`, false, maliyetUsd);
  return { metin, maliyetUsd, model: modelEtiketi(cevap.model), kesik: cevap.stop_reason === "max_tokens", stopReason: cevap.stop_reason ?? null };
}

/** "claude-opus-5-5" (direct API) or "anthropic/claude-opus-5.5" (OpenRouter) -> one "anthropic/…" label */
const modelEtiketi = (m: string) => (m.includes("/") ? m : `anthropic/${m}`);

/** anthropicPdfOku with the OpenRouter fallback (see yedekli) */
export const claudePdfOku = (secenek: Omit<Parameters<typeof anthropicPdfOku>[0], "yol">) => yedekli((yol) => anthropicPdfOku({ ...secenek, yol }));

export async function anthropicChat(secenek: {
  /** OpenRouter-style slug, e.g. "anthropic/claude-sonnet-5.5" */
  model: string;
  mesajlar: ChatMesaj[];
  maxTokens: number;
  timeoutMs: number;
  effort?: string;
}): Promise<AnthropicSonucu> {
  const model = anthropicModelKimligi(secenek.model);
  const { system, messages } = mesajlariCevir(secenek.mesajlar);
  const effort = ((["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === secenek.effort) as Effort | undefined) ?? varsayilanEffort(model);

  // The SDK timeout only covers the wait for response headers; a stream that stalls
  // afterwards would hang. This aborts the whole call, like the OpenRouter route does.
  const kesici = new AbortController();
  const sayac = setTimeout(() => kesici.abort(), secenek.timeoutMs);
  let cevap: Anthropic.Beta.BetaMessage;
  try {
    // Streaming keeps long generations under HTTP timeouts; only the final message is used.
    cevap = await istemciyiAl()
      .beta.messages.stream(
        {
          model,
          max_tokens: secenek.maxTokens + THINKING_HEADROOM,
          ...(system.length ? { system } : {}),
          messages,
          ...(effort ? { output_config: { effort } } : {}),
          // A safety-classifier false positive is re-run server-side on the model
          // Anthropic recommends instead of surfacing as a refusal.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { timeout: secenek.timeoutMs, signal: kesici.signal },
      )
      .finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      throw new AnthropicYoluHatasi(`Anthropic anahtarı reddedildi (${e.status})`, true);
    }
    if (e instanceof Anthropic.APIError) {
      // 402 billing_error, or a 400 saying the credit balance is too low
      const kredi = e.status === 402 || e.type === "billing_error" || /credit balance/i.test(e.message);
      throw new AnthropicYoluHatasi(`Anthropic ${e.status ?? "bağlantı"}: ${e.message.slice(0, 160)}`, kredi);
    }
    throw new AnthropicYoluHatasi(`Anthropic'e ulaşılamadı: ${(e as Error).message}`, false);
  } finally {
    clearTimeout(sayac);
  }

  const u = cevap.usage;
  const okuma = u.cache_read_input_tokens ?? 0;
  const yazma = u.cache_creation_input_tokens ?? 0;
  const maliyetUsd = maliyetHesapla(cevap.model, model, u);

  if (cevap.stop_reason === "refusal") throw new AnthropicYoluHatasi("Anthropic isteği reddetti (refusal)", false, maliyetUsd);
  const icerik = cevap.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  if (!icerik.trim()) {
    throw new AnthropicYoluHatasi(`Anthropic boş cevap döndürdü (stop_reason: ${cevap.stop_reason})`, false, maliyetUsd);
  }

  return {
    icerik,
    // Same convention as the OpenAI-compatible route: input total includes the cached part
    girdiToken: u.input_tokens + okuma + yazma,
    ciktiToken: u.output_tokens,
    onbellekToken: okuma,
    maliyetUsd,
    model: `anthropic/${cevap.model}`,
  };
}

/**
 * One call whose answer must match a JSON schema (structured outputs,
 * `output_config.format`): Ablam Kariyer's per-announcement extraction. Streams, like
 * the other calls here, so a long answer stays under HTTP timeouts. Additive: nothing
 * else uses it, and the defaults of the functions above are untouched.
 */
export async function anthropicSemaliJson<T>(secenek: {
  /** OpenRouter-style slug, e.g. "anthropic/claude-opus-5.5" */
  model: string;
  sistem: string;
  kullanici: string;
  sema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
  effort?: Effort;
  /** Default: the direct Anthropic API */
  yol?: Yol;
}): Promise<{ veri: T; maliyetUsd: number; model: string; girdiToken: number; ciktiToken: number }> {
  const yol = secenek.yol ?? "anthropic";
  const ad = YOL_ADI[yol];
  if (yol === "anthropic" && !anthropicAcikMi()) throw new AnthropicYoluHatasi("ANTHROPIC_API_KEY tanımlı değil", true);
  const model = yol === "anthropic" ? anthropicModelKimligi(secenek.model) : secenek.model;
  const kesici = new AbortController();
  const sayac = setTimeout(() => kesici.abort(), secenek.timeoutMs);
  let cevap: Anthropic.Beta.BetaMessage;
  try {
    cevap = await (yol === "anthropic" ? istemciyiAl() : yedekIstemciyiAl())
      .beta.messages.stream(
        {
          model,
          max_tokens: secenek.maxTokens,
          system: [{ type: "text", text: secenek.sistem, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: secenek.kullanici }],
          output_config: { ...(secenek.effort ? { effort: secenek.effort } : {}), format: { type: "json_schema", schema: secenek.sema } },
          ...(yol === "anthropic" ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        },
        { timeout: secenek.timeoutMs, signal: kesici.signal },
      )
      .finalMessage();
  } catch (e) {
    throw yolHatasi(e, yol);
  } finally {
    clearTimeout(sayac);
  }
  const maliyetUsd = maliyetHesapla(cevap.model, model, cevap.usage);
  if (cevap.stop_reason === "refusal") throw new AnthropicYoluHatasi(`${ad} isteği reddetti (refusal)`, false, maliyetUsd);
  if (cevap.stop_reason === "max_tokens") throw new AnthropicYoluHatasi(`${ad} cevabı çıktı sınırında kesildi`, false, maliyetUsd);
  // Opus 5.6 / Sonnet 5.6: output that never matched the schema ends as a 200 with this stop reason
  if ((cevap.stop_reason as string | null) === "schema_enforcement_failed") {
    throw new AnthropicYoluHatasi(`${ad} cevabı şemaya uydurulamadı (schema_enforcement_failed)`, false, maliyetUsd);
  }
  const icerik = cevap.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  let veri: T;
  try {
    veri = JSON.parse(icerik) as T;
  } catch {
    throw new AnthropicYoluHatasi(`${ad} şemalı cevabı JSON değil (stop_reason: ${cevap.stop_reason})`, false, maliyetUsd);
  }
  const u = cevap.usage;
  return {
    veri,
    maliyetUsd,
    model: modelEtiketi(cevap.model),
    girdiToken: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    ciktiToken: u.output_tokens,
  };
}

/** anthropicSemaliJson with the OpenRouter fallback (see yedekli) */
export const claudeSemaliJson = <T>(secenek: Omit<Parameters<typeof anthropicSemaliJson>[0], "yol">) =>
  yedekli((yol) => anthropicSemaliJson<T>({ ...secenek, yol }));

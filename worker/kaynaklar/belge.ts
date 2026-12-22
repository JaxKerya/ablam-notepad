// Plain-text extraction from announcement attachments (PDF, DOCX, RTF, XLSX, ODS, ODT).
//
// Public-sector sources (Kamu İlan, Yerel Yönetimler) publish the actual
// announcement — position, KPSS score type, education requirement — only in an
// attached file; the list title ("16 SÖZLEŞMELİ PERSONEL ALACAK") does not say
// whether the job fits. The scoring model needs this text.

import { unzipSync, strFromU8 } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";
import { AnthropicYoluHatasi, claudePdfOku, claudeYoluAcikMi } from "../../lib/ai-anthropic";
import { varliklariCoz } from "./http";

/** First line of a text Claude transcribed from a scanned PDF; tells the scorer and the reader where it came from */
export const GORSEL_PDF_NOTU = "[Bu metin taranmış PDF görüntüsünden okundu; tablo ve sayılarda okuma hatası olabilir, ilanın aslından doğrula.]";

const GORSEL_PDF_TALIMATI = `Bu PDF bir Türk kamu kurumunun personel alım ilanı; sayfalar taranmış görüntü.
İlanın metnini olduğu gibi Türkçe yaz: başlıklar, kadro/pozisyon tabloları, öğrenim ve KPSS şartları, tarihler, başvuru yeri ve istenen belgeler.
Tabloları satır satır yaz, hücreleri " | " ile ayır. Okuyamadığın yere [okunamadı] yaz.
Yorum, özet ya da açıklama ekleme; yalnızca metni yaz.`;

/** First line of a text Claude transcribed from an image file (.jpg/.png); same warning, for the scorer and the reader */
export const GORSEL_RESIM_NOTU = "[Bu metin ilanın resim dosyasından okundu; tablo ve sayılarda okuma hatası olabilir, ilanın aslından doğrula.]";

const GORSEL_RESIM_TALIMATI = `Bu görüntü bir Türk kamu kurumunun personel alım ilanı: taranmış ya da fotoğrafı çekilmiş bir sayfa.
İlanın metnini olduğu gibi Türkçe yaz: başlıklar, kadro/pozisyon tabloları, öğrenim ve KPSS şartları, tarihler, başvuru yeri ve istenen belgeler.
Tabloları satır satır yaz, hücreleri " | " ile ayır. Okuyamadığın yere [okunamadı] yaz.
Görüntüde ilan metni yoksa yalnızca [metin yok] yaz. Yorum, özet ya da açıklama ekleme; yalnızca metni yaz.`;

/**
 * Image bytes sent as they are up to this size. The API takes 10 MB of base64 per image
 * and 8000 px a side; the OpenRouter fallback may be served by a provider with a 5 MB
 * base64 limit, and base64 adds a third, so 3.5 MB of file stays under both. A larger
 * (or wider) image is shrunk first (resmiKucult).
 */
const RESIM_EN_BUYUK_BAYT = 3_500_000;
/** Long edge after shrinking: above what the models look at natively (~2576 px), so no text is lost to it */
const RESIM_UZUN_KENAR = 3000;
/** One page of text; far above any single-page announcement, only a guard */
const RESIM_CIKTI_TOKEN = 16_000;
const RESIM_ZAMAN_ASIMI_MS = 5 * 60_000;

/**
 * Output budget for one transcription. Opus 5.5 and Sonnet 5.5 allow 128k output
 * tokens; lib/ai-anthropic.ts adds THINKING_HEADROOM (16k) on top, so 100k + 16k
 * stays under that. 100k tokens are ~145k Turkish characters, well beyond the longest
 * scan seen so far (Doğa Koruma, 10.12.2026: ~52k characters). A technical safety
 * ceiling, not a content rule: a range whose transcript hits it is read again in halves
 * (gorselPdfOkuAyrintili); only a single page that still hits it is logged and marked
 * (GORSEL_KESIK_NOTU).
 */
const GORSEL_CIKTI_TOKEN = 100_000;
/** Only guards against a hung stream; a long scan takes minutes (~3 min for 52k characters) */
const GORSEL_ZAMAN_ASIMI_MS = 30 * 60_000;
/**
 * Claude's PDF input limit per call (lib/ai-anthropic.ts PDF_EN_BUYUK_BAYT; the API takes
 * 32 MB per request and base64 adds a third). Not a file limit: gorselPdfOkuAyrintili
 * splits a larger scan into page ranges under it. Only a single page over it stays
 * unread (logged GUVENLIK_TAVANI, marked in the text).
 */
const GORSEL_EN_BUYUK_BAYT = 20 * 1024 * 1024;
const mbYaz = (bayt: number) => `${Math.round(bayt / 1e6)} MB`;
/**
 * Appended when the transcript hit GORSEL_CIKTI_TOKEN. Contains both "kısaltıldı" and
 * "okunamadı" so lib/kariyer.ts EKSIK_NOTU treats the text as incomplete.
 */
export const GORSEL_KESIK_NOTU = "[… döküm sınırda kesildi; kalan sayfalar okunamadı, kısaltıldı]";
/**
 * Put above the text layer of a scanned PDF whose page images could not be read
 * (no permission, pdf.js cannot split an oversized file, or every call failed): the scorer sees
 * the fragment AND knows the rest is missing ("okunamadı" for EKSIK_NOTU).
 */
export const KISMI_METIN_NOTU =
  "[Bu dosya taranmış görüntü; sayfa görüntülerindeki metin okunamadı. Aşağıda yalnızca dosyanın metin katmanından çıkan kısım var, ilanın tamamı değil.]";

/**
 * Pages per Claude call when a scan is split. One call is bounded by the request size
 * (GORSEL_EN_BUYUK_BAYT), the API's 600-page limit and GORSEL_CIKTI_TOKEN of output;
 * 30 dense pages (~4k characters each, ~120k) stay under all three. A scan that fits
 * one call (at most this many pages and GORSEL_EN_BUYUK_BAYT) still goes in one call.
 */
const GORSEL_PARCA_SAYFA = 30;
/**
 * Claude calls for one file: a technical safety ceiling against a runaway file (100
 * parts are ~3000 pages), not a content rule. Pages past it are logged (GUVENLIK_TAVANI)
 * and marked in the text.
 */
const GORSEL_EN_COK_CAGRI = 100;

/**
 * Reason on a file's record when the reading route failed, not the file (no credit, a
 * rejected key, 429, 5xx, network). On 14-15.12.2026 the plan credit ran out and every
 * scan of that day was stored as "taranmış görüntü", told apart from a truly unreadable
 * file by nothing; worker/yenidenoku.ts now reads such a file again within hours and does
 * not count the try.
 */
export const OKUMA_SERVISI_NEDENI = "okuma servisi hatası";
/** When the route last failed in this process; 0 after a read that went through */
let sonServisArizasi = 0;
export const sonGorselServisArizasi = () => sonServisArizasi;

/**
 * What the visual reads (scanned PDFs, image files) cost since the last
 * okumaHarcamasiniAl call: the reads that gave a text and the billed failures (a refusal
 * or an empty answer is charged all the same). Until 15.12.2026 this spend was only in
 * each file's own log line and in no total; worker/ana.ts now adds it to the run's.
 */
let okumaHarcamasi = 0;
const harcamaEkle = (usd: unknown) => {
  const n = Number(usd);
  if (Number.isFinite(n) && n > 0) okumaHarcamasi += n;
};
/** Returns the visual-read spend collected so far and starts counting again from zero */
export function okumaHarcamasiniAl(): number {
  const toplam = okumaHarcamasi;
  okumaHarcamasi = 0;
  return toplam;
}
/** " ($0.0123)" for a failed call that was billed; empty otherwise */
const odenenYaz = (e: unknown) => (e instanceof AnthropicYoluHatasi && e.maliyetUsd > 0 ? ` ($${e.maliyetUsd.toFixed(4)})` : "");
/** Filled by gorselPdfOkuAyrintili for its caller: set when a call failed because of the route */
export interface GorselIzi {
  servisArizasi?: boolean;
}

/** "3. sayfa" / "3-17. sayfalar" */
const sayfaAraligi = (a: number, b: number) => (a === b ? `${a}. sayfa` : `${a}-${b}. sayfalar`);

/** Outcome of a scan transcription; null from gorselPdfOkuAyrintili means nothing usable came back */
export interface GorselOkuma {
  /** GORSEL_PDF_NOTU, then the transcript; every page that could not be read is marked in place ("okunamadı") */
  metin: string;
  /**
   * true when a part failed for a reason that may pass (API error, timeout, refusal,
   * empty answer): belgeOku then reports the file as "taranmis" so it is read again later.
   * Pages lost to a safety ceiling (one page over the vision size, the call ceiling, the
   * output ceiling on a single page) do not set it: they are marked, retrying cannot help.
   */
  eksik: boolean;
}

/**
 * Reads a scanned announcement PDF with Claude (no text layer, so unpdf finds nothing).
 * A file too large for one call (over GORSEL_EN_BUYUK_BAYT or GORSEL_PARCA_SAYFA pages),
 * or one whose transcript hit the output ceiling, is split into page ranges with pdf.js
 * (extractPages, bundled in unpdf) and read range by range, in order; a range still over
 * the size limit is halved until it fits. Returns null when no Claude route is set up or
 * no range could be read: the caller then falls back to the text layer or its
 * "scanned, unreadable" note. The plan credit is spent first (direct Anthropic API); when
 * that route is down the same call goes to OpenRouter (lib/ai-anthropic.ts claudePdfOku).
 */
export async function gorselPdfOkuAyrintili(
  veri: ArrayBuffer | Uint8Array,
  log: (m: string) => void,
  etiket: string,
  /** Shorter transcripts are treated as failed reads; a cancellation notice is legitimately short */
  enAzKarakter = 200,
  iz?: GorselIzi
): Promise<GorselOkuma | null> {
  if (!claudeYoluAcikMi()) return null;
  const model = process.env.AI_PDF_MODEL?.trim() || process.env.AI_GRADE_MODEL?.trim() || "anthropic/claude-opus-5.6";
  const bayt = veri instanceof Uint8Array ? veri : new Uint8Array(veri);

  /** One Claude call; null when it failed (already logged) */
  const cagir = async (pdf: Uint8Array, talimat: string, ne: string): Promise<{ metin: string; kesik: boolean } | null> => {
    try {
      const { metin, maliyetUsd, kesik } = await claudePdfOku({
        model,
        pdf,
        talimat,
        effort: "low",
        // Passed here, not as lib defaults: Ders and YouTube share anthropicPdfOku's defaults
        maxTokens: GORSEL_CIKTI_TOKEN,
        timeoutMs: GORSEL_ZAMAN_ASIMI_MS,
      });
      harcamaEkle(maliyetUsd);
      const temiz = metniToparla(metin);
      sonServisArizasi = 0;
      log(`${etiket}: taranmış PDF ${ne} görüntüden okundu (${temiz.length} karakter, $${maliyetUsd.toFixed(4)})${kesik ? `, ${GORSEL_CIKTI_TOKEN} çıktı token sınırında kesildi` : ""}`);
      return { metin: temiz, kesik };
    } catch (e) {
      // The route failed (after the fallback too), not this file: a timeout or a refused
      // request is about the file and is not marked
      if (e instanceof AnthropicYoluHatasi && (e.yedeklenir || e.kalici)) {
        sonServisArizasi = Date.now();
        if (iz) iz.servisArizasi = true;
      }
      if (e instanceof AnthropicYoluHatasi) harcamaEkle(e.maliyetUsd);
      log(`${etiket}: taranmış PDF ${ne} okunamadı${odenenYaz(e)}: ${(e as Error).message}`);
      return null;
    }
  };

  // Page count, and the handle that cuts page ranges; a PDF pdf.js cannot parse can still go whole
  let belge: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    belge = await getDocumentProxy(bayt.slice(), { verbosity: 0 });
  } catch {
    belge = undefined;
  }
  const toplam = belge?.numPages;
  let kesikTamami = false;
  try {
    // The whole file in one call when it fits (the usual case)
    if (bayt.byteLength <= GORSEL_EN_BUYUK_BAYT && (!toplam || toplam <= GORSEL_PARCA_SAYFA)) {
      const r = await cagir(bayt, GORSEL_PDF_TALIMATI, "(tamamı)");
      if (!r) return null;
      if (!r.kesik || !belge || !toplam || toplam < 2) {
        if (r.kesik) {
          log(`${etiket}: GUVENLIK_TAVANI taranmış PDF dökümü ${GORSEL_CIKTI_TOKEN} çıktı token sınırında kesildi (${r.metin.length} karakter) ve sayfalara bölünemedi; kalanı okunamadı`);
        }
        if (r.metin.length < enAzKarakter) return null;
        return { metin: `${GORSEL_PDF_NOTU}\n${r.metin}${r.kesik ? `\n${GORSEL_KESIK_NOTU}` : ""}`, eksik: false };
      }
      // Cut at the output ceiling: read again in halves below
      kesikTamami = true;
      log(`${etiket}: taranmış PDF dökümü çıktı sınırına ulaştı; ${toplam} sayfa parçalara bölünüp yeniden okunuyor`);
    }
    if (!belge || !toplam) {
      log(`${etiket}: GUVENLIK_TAVANI taranmış PDF ${mbYaz(bayt.byteLength)}, görsel okuma tavanı ${mbYaz(GORSEL_EN_BUYUK_BAYT)} üstü ve sayfalara bölünemedi (pdf.js açamadı); görüntüden okunamadı`);
      return null;
    }
    const kaynak = belge;
    const sayfaSayisi = toplam;

    const parcalar: string[] = [];
    let okunanKarakter = 0;
    let cagri = 0;
    let eksik = false;
    const aralikOku = async (a: number, b: number): Promise<void> => {
      if (cagri >= GORSEL_EN_COK_CAGRI) {
        log(`${etiket}: GUVENLIK_TAVANI taranmış PDF ${sayfaAraligi(a, b)} okunmadı (dosya başına ${GORSEL_EN_COK_CAGRI} görsel okuma tavanı)`);
        parcalar.push(`[… ${sayfaAraligi(a, b)} güvenlik tavanı nedeniyle okunamadı, kısaltıldı]`);
        return;
      }
      let dilim: Uint8Array;
      try {
        dilim = await kaynak.extractPages([{ document: null, includePages: [[a - 1, b - 1]] }]);
      } catch (e) {
        log(`${etiket}: taranmış PDF ${sayfaAraligi(a, b)} ayrılamadı: ${(e as Error).message.slice(0, 120)}`);
        parcalar.push(`[… ${sayfaAraligi(a, b)} okunamadı]`);
        eksik = true;
        return;
      }
      if (dilim.byteLength > GORSEL_EN_BUYUK_BAYT) {
        if (a < b) {
          const orta = Math.floor((a + b) / 2);
          await aralikOku(a, orta);
          await aralikOku(orta + 1, b);
          return;
        }
        log(`${etiket}: GUVENLIK_TAVANI taranmış PDF ${a}. sayfa ${mbYaz(dilim.byteLength)}, görsel okuma tavanı ${mbYaz(GORSEL_EN_BUYUK_BAYT)} üstü; okunamadı`);
        parcalar.push(`[… ${a}. sayfa görsel okuma tavanının üstünde (${mbYaz(dilim.byteLength)}); okunamadı, kısaltıldı]`);
        return;
      }
      cagri++;
      const talimat = `${GORSEL_PDF_TALIMATI}\nBu dosya ilanın yalnızca ${a}-${b}. sayfalarını içeriyor (ilan toplam ${sayfaSayisi} sayfa); yalnızca bu sayfaları yaz.`;
      const r = await cagir(dilim, talimat, sayfaAraligi(a, b));
      if (!r || !r.metin) {
        parcalar.push(`[… ${sayfaAraligi(a, b)} okunamadı]`);
        eksik = true;
        return;
      }
      if (r.kesik && a < b) {
        // Too much text for one answer: the halves fit
        const orta = Math.floor((a + b) / 2);
        await aralikOku(a, orta);
        await aralikOku(orta + 1, b);
        return;
      }
      if (r.kesik) log(`${etiket}: GUVENLIK_TAVANI taranmış PDF ${a}. sayfanın dökümü ${GORSEL_CIKTI_TOKEN} çıktı token sınırında kesildi`);
      okunanKarakter += r.metin.length;
      parcalar.push(`${r.metin}${r.kesik ? `\n${GORSEL_KESIK_NOTU}` : ""}`);
    };
    // After a cut whole-file read the same range again would be cut again: start from halves
    const adim = kesikTamami ? Math.ceil(sayfaSayisi / 2) : GORSEL_PARCA_SAYFA;
    for (let a = 1; a <= sayfaSayisi; a += adim) {
      await aralikOku(a, Math.min(sayfaSayisi, a + adim - 1));
    }
    log(`${etiket}: taranmış PDF ${sayfaSayisi} sayfa, ${cagri} parçada okundu (${okunanKarakter} karakter${eksik ? "; okunamayan sayfalar var" : ""})`);
    if (okunanKarakter < enAzKarakter) return null;
    return { metin: `${GORSEL_PDF_NOTU}\n${parcalar.join("\n\n")}`, eksik };
  } finally {
    await belge?.loadingTask.destroy().catch(() => {});
  }
}

/**
 * Re-encodes an image that is over the vision limits as a JPEG of at most RESIM_UZUN_KENAR
 * a side. sharp is installed with Next (not a dependency of its own here): when it is
 * missing or cannot decode the file, null comes back and the caller reports the image as
 * too large instead of sending bytes the API would refuse.
 */
async function resmiKucult(bayt: Uint8Array): Promise<Uint8Array | null> {
  try {
    const sharp = (await import("sharp")).default;
    const cikti = await sharp(bayt)
      .rotate()
      .resize({ width: RESIM_UZUN_KENAR, height: RESIM_UZUN_KENAR, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    return new Uint8Array(cikti);
  } catch {
    return null;
  }
}

/**
 * Width, height and EXIF orientation from the file's header; null when sharp is missing
 * or the file is not an image it reads
 */
async function resimBoyutu(bayt: Uint8Array): Promise<{ en: number; boy: number; yon: number } | null> {
  try {
    const sharp = (await import("sharp")).default;
    const { width, height, orientation } = await sharp(bayt).metadata();
    return width && height ? { en: width, boy: height, yon: orientation ?? 1 } : null;
  } catch {
    return null;
  }
}

/**
 * Outcome of an image transcription: the text, or why there is none. taranmis = may be
 * readable on a later run (the route failed, a timeout); buyuk and bos would come out the same.
 */
type ResimOkuma = { metin: string } | { metin: null; neden: string; durum: "taranmis" | "buyuk" | "bos" };

/**
 * Reads an announcement published as an image file (.jpg/.png: a scanned or photographed
 * page) with Claude, like a scanned PDF. The route's failure is told apart from the
 * file's (iz.servisArizasi), as in gorselPdfOkuAyrintili.
 */
export async function gorselResimOku(
  veri: ArrayBuffer | Uint8Array,
  log: (m: string) => void,
  etiket: string,
  enAzKarakter = 200,
  iz?: GorselIzi
): Promise<ResimOkuma> {
  if (!claudeYoluAcikMi()) return { metin: null, neden: "görsel okuma yolu tanımlı değil", durum: "taranmis" };
  const model = process.env.AI_PDF_MODEL?.trim() || process.env.AI_GRADE_MODEL?.trim() || "anthropic/claude-opus-5.6";
  let bayt = veri instanceof Uint8Array ? veri : new Uint8Array(veri);
  let ortam: "image/jpeg" | "image/png" = bayt[0] === 0xff && bayt[1] === 0xd8 ? "image/jpeg" : "image/png";
  const boyut = await resimBoyutu(bayt);
  const sinirUstu = bayt.byteLength > RESIM_EN_BUYUK_BAYT || (!!boyut && Math.max(boyut.en, boyut.boy) > 7900);
  // A photo stored sideways (EXIF orientation) is turned upright too: the tag is not
  // relied on to survive the trip
  if (sinirUstu || (boyut?.yon ?? 1) > 1) {
    const kucuk = await resmiKucult(bayt);
    if (kucuk && kucuk.byteLength <= RESIM_EN_BUYUK_BAYT) {
      bayt = kucuk;
      ortam = "image/jpeg";
    } else if (sinirUstu) {
      log(`${etiket}: GUVENLIK_TAVANI resim dosyası ${mbYaz(bayt.byteLength)}, görsel okuma tavanı üstü ve küçültülemedi; okunamadı`);
      return { metin: null, neden: `resim ${mbYaz(bayt.byteLength)}, görsel okuma tavanı üstü`, durum: "buyuk" };
    }
  }
  try {
    const { metin, maliyetUsd, kesik } = await claudePdfOku({
      model,
      pdf: bayt,
      ortam,
      talimat: GORSEL_RESIM_TALIMATI,
      effort: "low",
      maxTokens: RESIM_CIKTI_TOKEN,
      timeoutMs: RESIM_ZAMAN_ASIMI_MS,
    });
    harcamaEkle(maliyetUsd);
    const temiz = metniToparla(metin);
    sonServisArizasi = 0;
    if (temiz.length < enAzKarakter || /^\[metin yok\]$/i.test(temiz)) {
      log(`${etiket}: resim dosyasında ilan metni bulunamadı (${temiz.length} karakter, $${maliyetUsd.toFixed(4)})`);
      return { metin: null, neden: "resim dosyasında okunur metin yok", durum: "bos" };
    }
    log(`${etiket}: resim dosyası görüntüden okundu (${temiz.length} karakter, $${maliyetUsd.toFixed(4)})${kesik ? ", çıktı sınırında kesildi" : ""}`);
    return { metin: `${GORSEL_RESIM_NOTU}\n${temiz}${kesik ? `\n${GORSEL_KESIK_NOTU}` : ""}` };
  } catch (e) {
    const servis = e instanceof AnthropicYoluHatasi && (e.yedeklenir || e.kalici);
    if (servis) {
      sonServisArizasi = Date.now();
      if (iz) iz.servisArizasi = true;
    }
    if (e instanceof AnthropicYoluHatasi) harcamaEkle(e.maliyetUsd);
    log(`${etiket}: resim dosyası okunamadı${odenenYaz(e)}: ${(e as Error).message}`);
    return { metin: null, neden: servis ? OKUMA_SERVISI_NEDENI : "resim dosyası okunamadı", durum: "taranmis" };
  }
}

/**
 * gorselPdfOkuAyrintili as plain text (null when nothing usable came back); unread
 * pages stay marked in the text ("okunamadı").
 */
export async function gorselPdfOku(
  veri: ArrayBuffer | Uint8Array,
  log: (m: string) => void,
  etiket: string,
  enAzKarakter = 200
): Promise<string | null> {
  return (await gorselPdfOkuAyrintili(veri, log, etiket, enAzKarakter))?.metin ?? null;
}

/**
 * Technical safety ceiling of the text path (unpdf, fflate): 100 MB is far beyond any
 * announcement seen. Only a larger file is skipped; belgeOku logs GUVENLIK_TAVANI and
 * reports it as "buyuk".
 */
const EN_BUYUK_BAYT = 100 * 1024 * 1024;

/** Text layer of a PDF; "" only for a file over the EN_BUYUK_BAYT safety ceiling */
export async function pdfMetni(veri: ArrayBuffer): Promise<string> {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  return metniToparla((await pdfSayfalari(veri)).sayfalar.join("\n"));
}

/**
 * Text of every page of a PDF. unpdf transfers (detaches) the buffer it is given;
 * a copy keeps the caller's bytes usable, e.g. for gorselPdfOku when the file
 * turns out to be a scan. verbosity 0 keeps pdf.js font warnings ("TT: undefined
 * function") out of the worker log.
 */
export async function pdfSayfalari(veri: ArrayBuffer | Uint8Array): Promise<{ sayfalar: string[]; toplamSayfa: number }> {
  const kopya = veri instanceof Uint8Array ? veri.slice() : new Uint8Array(veri.slice(0));
  const belge = await getDocumentProxy(kopya, { verbosity: 0 });
  try {
    const { text, totalPages } = await extractText(belge, { mergePages: false });
    return { sayfalar: text, toplamSayfa: totalPages };
  } finally {
    await belge.loadingTask.destroy().catch(() => {});
  }
}

/** ole: legacy Word/Excel (.doc/.xls), not read */
export type BelgeTuru = "pdf" | "docx" | "xlsx" | "ods" | "odt" | "rtf" | "ole" | "resim" | "html" | "bilinmiyor";

/**
 * File type from the bytes, never from the extension or the server's header: Word
 * saves RTF under .doc names, ilan.gov.tr's fileType is unreliable, and ÖSYM,
 * İŞKUR and Kamu İlan answer a refused or broken request with an HTML page and HTTP 200.
 */
export function belgeTuru(veri: ArrayBuffer | Uint8Array): BelgeTuru {
  const b = veri instanceof Uint8Array ? veri : new Uint8Array(veri);
  const bas = Buffer.from(b.subarray(0, 8)).toString("latin1");
  if (bas.startsWith("%PDF")) return "pdf";
  if (bas.startsWith("{\\rtf")) return "rtf";
  if (bas.startsWith("PK")) {
    // The zip's central directory lists the member names; look for the main part
    const tampon = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    if (tampon.includes("word/document.xml")) return "docx";
    if (tampon.includes("xl/workbook.xml")) return "xlsx";
    // OpenDocument: the uncompressed "mimetype" member names the type
    if (tampon.includes("application/vnd.oasis.opendocument.spreadsheet")) return "ods";
    if (tampon.includes("application/vnd.oasis.opendocument.text")) return "odt";
    return "bilinmiyor";
  }
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return "ole";
  if ((b[0] === 0xff && b[1] === 0xd8) || bas.startsWith("\x89PNG")) return "resim";
  if (/^\s*</.test(Buffer.from(b.subarray(0, 64)).toString("latin1"))) return "html";
  return "bilinmiyor";
}

/**
 * What a file is to the announcement, which decides when its text counts as a scan:
 * - ana: the announcement itself (Kamu İlan, İŞKUR Kamu, a Yerel Yönetimler main file).
 *   metinYetersizMi: a header line alone (KGM 121 characters, Doğa Koruma 116 characters
 *   over 13 pages) is a scan.
 * - ek: an annex (position table, special requirements). Real tables are short and
 *   carry none of the ad words (Sağlık table 171 characters, Adalet hizmetli list 254;
 *   metinYetersizMi flagged 5 of 15 real Adalet tables, 10.12.2026), so only an
 *   (almost) empty text layer counts as a scan.
 * - duyuru: a cancellation/correction notice; a real one can be 245 characters (Giresun).
 */
export type BelgeRolu = "ana" | "ek" | "duyuru";

export function taranmisMi(sayfalar: string[], rol: BelgeRolu): boolean {
  const metin = metniToparla(sayfalar.join("\n"));
  if (rol === "ana") return !metin || metinYetersizMi(metin);
  const harf = (metin.match(/\p{L}/gu) ?? []).length;
  // A notice is short by nature; any real text layer is the notice itself
  if (rol === "duyuru") return harf < 30;
  if (harf < 30) return true;
  const sayfa = Math.max(1, sayfalar.length);
  if (metin.length / sayfa < 40) return true;
  // Mostly blank pages in a longer document: a scan with a typed cover or footer
  const bos = sayfalar.filter((s) => s.replace(/\s+/g, "").length < 20).length;
  return sayfalar.length >= 3 && bos / sayfalar.length >= 0.5;
}

export type BelgeDurumu = "okundu" | "gorselOkundu" | "taranmis" | "buyuk" | "desteklenmiyor" | "bos";

export interface BelgeSonucu {
  durum: BelgeDurumu;
  tur: BelgeTuru;
  /**
   * Readable text. okundu/gorselOkundu: the file's text (a Claude transcript starts with
   * GORSEL_PDF_NOTU; pages lost to a safety ceiling are marked in place, GORSEL_KESIK_NOTU
   * after a cut). taranmis: either a Claude transcript in which some pages failed for a
   * passing reason (marked "[… N. sayfa okunamadı]", read again on a later run), or the
   * PDF's text layer under KISMI_METIN_NOTU; buyuk: that text layer; "" when neither has
   * any letters. Other durum: "".
   */
  metin: string;
  sayfa?: number;
  /** Short reason for the log when no text came out */
  neden?: string;
}

/**
 * Reads one downloaded file of any supported type. A scanned PDF (by the role's
 * rule) goes to Claude when gorselIzinli, split into page ranges when it is too large
 * for one call; when that is not possible or fails, its text layer is returned under
 * KISMI_METIN_NOTU (never thrown away, never passed off as the whole announcement).
 * An image file (.jpg/.png) is read by Claude too, but only when the caller says the
 * file is the announcement itself (resimIzinli): logos and photos among a page's
 * attachments must not be sent for reading.
 * Never throws for an unreadable file; the reason comes back.
 */
export async function belgeOku(
  veri: ArrayBuffer | Uint8Array,
  secenek: { rol: BelgeRolu; etiket: string; log: (m: string) => void; gorselIzinli: boolean; resimIzinli?: boolean }
): Promise<BelgeSonucu> {
  const bayt = veri instanceof Uint8Array ? veri : new Uint8Array(veri);
  const tur = belgeTuru(bayt);
  const tampon = () => bayt.buffer.slice(bayt.byteOffset, bayt.byteOffset + bayt.byteLength) as ArrayBuffer;
  const metinYolu = tur === "pdf" || tur === "docx" || tur === "rtf" || tur === "xlsx" || tur === "ods" || tur === "odt";
  if (metinYolu && bayt.byteLength > EN_BUYUK_BAYT) {
    secenek.log(`${secenek.etiket}: GUVENLIK_TAVANI ${mbYaz(bayt.byteLength)} dosya okunmadı (metin yolu tavanı ${mbYaz(EN_BUYUK_BAYT)})`);
    return { durum: "buyuk", tur, metin: "", neden: `${mbYaz(bayt.byteLength)}, güvenlik tavanı üstü` };
  }
  try {
    if (tur === "pdf") {
      let sayfalar: string[] = [];
      let sayfa: number | undefined;
      let katmanHatasi: string | undefined;
      try {
        ({ sayfalar, toplamSayfa: sayfa } = await pdfSayfalari(bayt));
      } catch (e) {
        // A PDF pdf.js cannot parse may still render for Claude; treat it as having no text layer
        katmanHatasi = (e as Error).message.slice(0, 120);
      }
      const katman = metniToparla(sayfalar.join("\n"));
      if (!katmanHatasi && !taranmisMi(sayfalar, secenek.rol)) return { durum: "okundu", tur, metin: katman, sayfa };
      const iz: GorselIzi = {};
      if (secenek.gorselIzinli) {
        // A short scanned annex or notice is legitimate; only the announcement itself must be long
        const okunan = await gorselPdfOkuAyrintili(bayt, secenek.log, secenek.etiket, secenek.rol === "ana" ? 200 : 30, iz);
        if (okunan && !okunan.eksik) return { durum: "gorselOkundu", tur, metin: okunan.metin, sayfa };
        // Some pages failed for a passing reason: what was read goes on (gaps marked "okunamadı")
        // and "taranmis" has the file read again on a later run
        if (okunan) {
          const neden = iz.servisArizasi ? `${OKUMA_SERVISI_NEDENI}, bazı sayfalar okunamadı` : "taranmış görüntü, bazı sayfalar okunamadı";
          return { durum: "taranmis", tur, metin: okunan.metin, sayfa, neden };
        }
      }
      // Never throw away text we have: the fragment goes on, marked as incomplete
      const metin = /\p{L}/u.test(katman) ? `${KISMI_METIN_NOTU}\n${katman}` : "";
      // (a file lost to the reading route is not judged here: it falls through to "taranmis")
      if (katmanHatasi && !metin && !iz.servisArizasi) return { durum: "bos", tur, metin: "", sayfa, neden: katmanHatasi };
      // Over the vision size and not splittable (pdf.js cannot open it): retrying cannot help
      return katmanHatasi && bayt.byteLength > GORSEL_EN_BUYUK_BAYT
        ? { durum: "buyuk", tur, metin, sayfa, neden: `taranmış görüntü, ${mbYaz(bayt.byteLength)}, bölünemedi (görsel okuma tavanı üstü)` }
        : { durum: "taranmis", tur, metin, sayfa, neden: iz.servisArizasi ? OKUMA_SERVISI_NEDENI : "taranmış görüntü" };
    }
    if (tur === "docx" || tur === "rtf" || tur === "xlsx" || tur === "ods" || tur === "odt") {
      const okuyucu = { docx: docxMetni, rtf: rtfMetni, xlsx: xlsxMetni, ods: odsMetni, odt: odtMetni }[tur];
      const metin = okuyucu(tampon());
      return metin ? { durum: "okundu", tur, metin } : { durum: "bos", tur, metin: "", neden: "metin çıkmadı" };
    }
    if (tur === "resim" && secenek.gorselIzinli && secenek.resimIzinli) {
      const iz: GorselIzi = {};
      const okunan = await gorselResimOku(bayt, secenek.log, secenek.etiket, secenek.rol === "ana" ? 200 : 30, iz);
      if (okunan.metin !== null) return { durum: "gorselOkundu", tur, metin: okunan.metin };
      // "taranmis" has the file read again on a later run (within hours when the route failed)
      return { durum: okunan.durum, tur, metin: "", neden: okunan.neden };
    }
    const neden =
      tur === "html"
        ? `dosya yerine sayfa geldi${(() => {
            const baslik = Buffer.from(bayt.subarray(0, 4000)).toString("utf8").match(/<title[^>]*>([^<]*)/i)?.[1]?.trim();
            return baslik ? ` ("${baslik.slice(0, 60)}")` : "";
          })()}`
        : tur === "ole"
          ? "eski Word/Excel (.doc/.xls) biçimi okunamıyor"
          : `${tur} biçimi okunmuyor`;
    return { durum: "desteklenmiyor", tur, metin: "", neden };
  } catch (e) {
    return { durum: "bos", tur, metin: "", neden: (e as Error).message.slice(0, 120) };
  }
}

/** WordprocessingML (a document, footnotes, header or footer part) -> plain text */
function wordXmlMetni(xml: string, notEtiketi: (tur: "footnote" | "endnote", id: string) => string = () => ""): string {
  const metin = xml
    // Text that is not shown: tracked deletions, field codes ("PAGE \* MERGEFORMAT" in
    // footers) and the fallback copy of a text box (its content is also in mc:Choice)
    .replace(/<w:delText\b[^>]*>[\s\S]*?<\/w:delText>/g, "")
    .replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/g, "")
    .replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/g, "")
    // A numbered footnote/endnote reference; a custom mark ("*") follows as text instead
    .replace(/<w:(footnote|endnote)Reference\b([^>]*)\/>/g, (_, tur: "footnote" | "endnote", ozn: string) =>
      /customMarkFollows="(?:1|true|on)"/.test(ozn) ? "" : notEtiketi(tur, ozn.match(/w:id="(-?\d+)"/)?.[1] ?? "")
    )
    // Line breaks inside a paragraph (Shift+Enter, a page break): dropped as tags they glued
    // the last word of one line to the first of the next ("MemuruÖğrenim")
    .replace(/<w:(?:br|cr)(?:\s[^>]*)?\/>/g, "\n")
    // Run content only: tab-stop definitions are <w:tab w:val=… w:pos=…/> in <w:tabs>
    .replace(/<w:tab\/>/g, " ")
    .replace(/<w:noBreakHyphen\/>/g, "-")
    // A cell's last paragraph ends with its cell, so a one-line cell keeps its row on one line
    .replace(/<\/w:p>(\s*<\/w:tc>)/g, "$1")
    .replace(/<\/w:tc>/g, " | ") // table cells, so a requirements table stays readable
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  // The separator after a row's last cell
  return metniToparla(varliklariCoz(metin)).replace(/(?: ?\|)+(?=\n|$)/g, "");
}

/** Footnotes/endnotes of a DOCX in document order, numbered as Word shows them (separators skipped) */
function docxNotlari(xml: string | undefined, tur: "footnote" | "endnote"): { numara: Map<string, number>; satirlar: string[] } {
  const numara = new Map<string, number>();
  const satirlar: string[] = [];
  if (!xml) return { numara, satirlar };
  const desen = new RegExp(`<w:${tur}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</w:${tur}>)`, "g");
  const etiket = tur === "footnote" ? "dipnot" : "sonnot";
  for (const m of xml.matchAll(desen)) {
    // separator, continuationSeparator, continuationNotice: the line above the notes
    if (/w:type="/.test(m[1]) && !/w:type="normal"/.test(m[1])) continue;
    const id = m[1].match(/w:id="(-?\d+)"/)?.[1] ?? "";
    numara.set(id, numara.size + 1);
    // <w:footnoteRef/> is where Word prints the number; the label carries it instead
    const metin = wordXmlMetni((m[2] ?? "").replace(/<w:(?:footnote|endnote)Ref\/>/g, ""));
    if (metin) satirlar.push(`[${etiket} ${numara.get(id)}] ${metin}`);
  }
  return { numara, satirlar };
}

const DOCX_UST_ALT = /^word\/(?:header|footer)\d*\.xml$/;

/**
 * DOCX is a zip. The body is word/document.xml; footnotes, endnotes, headers and footers
 * are separate parts and carry conditions too ("* KPSS P3 en az 70"), so they follow the
 * body under short headings. Headers and footers repeat per section: deduplicated, and
 * dropped when the body already contains them.
 */
export function docxMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const dosyalar = unzipSync(new Uint8Array(veri), {
    filter: (f) => f.name === "word/document.xml" || f.name === "word/footnotes.xml" || f.name === "word/endnotes.xml" || DOCX_UST_ALT.test(f.name),
  });
  const xml = dosyalar["word/document.xml"];
  if (!xml) return "";
  const oku = (ad: string) => (dosyalar[ad] ? strFromU8(dosyalar[ad]) : undefined);
  const dipnot = docxNotlari(oku("word/footnotes.xml"), "footnote");
  const sonnot = docxNotlari(oku("word/endnotes.xml"), "endnote");
  const govde = wordXmlMetni(strFromU8(xml), (tur, id) => {
    const n = (tur === "footnote" ? dipnot : sonnot).numara.get(id);
    return n ? ` [${tur === "footnote" ? "dipnot" : "sonnot"} ${n}]` : "";
  });
  // header1.xml, header2.xml, footer1.xml… in number order, headers first
  const sira = (ad: string) => [ad.includes("footer") ? 1 : 0, Number(ad.match(/(\d+)\.xml$/)?.[1] ?? 0)];
  const ustAlt: string[] = [];
  for (const ad of Object.keys(dosyalar)
    .filter((a) => DOCX_UST_ALT.test(a))
    .sort((a, b) => sira(a)[0] - sira(b)[0] || sira(a)[1] - sira(b)[1])) {
    const metin = wordXmlMetni(oku(ad) ?? "");
    if (metin && !ustAlt.includes(metin) && !govde.includes(metin)) ustAlt.push(metin);
  }
  const parcalar = [govde];
  if (dipnot.satirlar.length) parcalar.push(`### Dipnotlar\n${dipnot.satirlar.join("\n")}`);
  if (sonnot.satirlar.length) parcalar.push(`### Sonnotlar\n${sonnot.satirlar.join("\n")}`);
  if (ustAlt.length) parcalar.push(`### Üst ve alt bilgi\n${ustAlt.join("\n")}`);
  return metniToparla(parcalar.filter(Boolean).join("\n\n"));
}

// ---------------------------------------------------------------------------
// Spreadsheets (XLSX, ODS): one "### <sheet name>" heading per sheet, one row per line,
// cells joined by " | " like the DOCX/HTML tables. Empty cells inside a row are kept
// so values stay under their column; empty rows are skipped.

/** Rows of one sheet (cells by column index, holes = empty) -> text lines */
function tabloSatirlari(satirlar: string[][]): string[] {
  const dolu = (h: string | undefined) => !!h && h.trim() !== "";
  let enSol = Infinity;
  for (const s of satirlar) {
    const i = s.findIndex(dolu);
    if (i >= 0 && i < enSol) enSol = i;
  }
  const cikti: string[] = [];
  for (const s of satirlar) {
    let son = s.length - 1;
    while (son >= 0 && !dolu(s[son])) son--;
    if (son < 0) continue;
    const hucreler: string[] = [];
    for (let i = enSol; i <= son; i++) hucreler.push((s[i] ?? "").trim());
    cikti.push(hucreler.join(" | "));
  }
  return cikti;
}

/** XML text content: tags dropped, entities and OOXML "_x000D_" escapes decoded, whitespace to one space */
function xmlDuzMetin(xml: string): string {
  return varliklariCoz(xml.replace(/<[^>]+>/g, ""))
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

const xmlOzellik = (ozellikler: string, ad: string) => ozellikler.match(new RegExp(`(?:^|\\s)${ad}="([^"]*)"`))?.[1];

/** "AB" -> 27 (0-based column index from a cell reference like "AB12") */
function sutunNo(ref: string | undefined): number | undefined {
  const harf = ref?.match(/^([A-Z]+)/)?.[1];
  if (!harf) return undefined;
  let n = 0;
  for (const c of harf) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

/** Text of a shared or inline rich string: every <t>, phonetic runs (<rPh>) left out */
function xlsxDizgi(xml: string): string {
  const temiz = xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  return xmlDuzMetin(Array.from(temiz.matchAll(/<(?:\w+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g), (m) => m[1] ?? "").join(""));
}

/** Built-in Excel number formats that show a date (14-22, 45-47) or a percentage (9, 10) */
const XLSX_TARIH_KODLARI = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** How a numeric cell is shown, by its style index: as a date/time, a percentage or a plain number */
function xlsxBicimleri(stiller: string | undefined): ("tarih" | "saat" | "yuzde" | undefined)[] {
  if (!stiller) return [];
  const ozel = new Map<number, string>();
  for (const m of stiller.matchAll(/<(?:\w+:)?numFmt\b([^>]*)\/?>/g)) {
    const id = Number(xmlOzellik(m[1], "numFmtId"));
    const kod = xmlOzellik(m[1], "formatCode");
    if (kod !== undefined) ozel.set(id, varliklariCoz(kod));
  }
  const xfler = stiller.match(/<(?:\w+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellXfs>/)?.[1] ?? "";
  return Array.from(xfler.matchAll(/<(?:\w+:)?xf\b([^>]*?)\/?>/g), (m) => {
    const id = Number(xmlOzellik(m[1], "numFmtId") ?? 0);
    if (XLSX_TARIH_KODLARI.has(id)) return "tarih";
    if (id === 9 || id === 10) return "yuzde";
    const kod = ozel.get(id);
    if (!kod) return undefined;
    // Quoted literals, [colour]/[locale] blocks and escaped characters are not format letters
    const harfler = kod.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
    if (/[dy]/i.test(harfler)) return "tarih";
    if (/[hs]/i.test(harfler)) return "saat";
    if (harfler.includes("%")) return "yuzde";
    return undefined;
  });
}

const ikiHane = (n: number) => String(n).padStart(2, "0");

/** Excel serial date -> "gg.aa.yyyy" (with " ss:dd" when it has a time part) */
function xlsxTarih(seri: number, tarih1904: boolean, yalnizSaat: boolean): string {
  // 1899-12-30 absorbs Excel's phantom 29.02.1900; the 1904 system starts at 1904-01-01
  const ms = Math.round((seri + (tarih1904 ? 1462 : 0) - 25569) * 86_400_000);
  const t = new Date(ms);
  const saat = `${ikiHane(t.getUTCHours())}:${ikiHane(t.getUTCMinutes())}`;
  if (yalnizSaat) return saat;
  const gun = `${ikiHane(t.getUTCDate())}.${ikiHane(t.getUTCMonth() + 1)}.${t.getUTCFullYear()}`;
  return seri % 1 ? `${gun} ${saat}` : gun;
}

/** Sheets in workbook order with their part names (from xl/workbook.xml and its rels) */
function xlsxSayfalari(dosyalar: Record<string, Uint8Array>): { ad: string; yol: string }[] {
  const kitap = dosyalar["xl/workbook.xml"] ? strFromU8(dosyalar["xl/workbook.xml"]) : "";
  const iliskiler = dosyalar["xl/_rels/workbook.xml.rels"] ? strFromU8(dosyalar["xl/_rels/workbook.xml.rels"]) : "";
  const hedef = new Map<string, string>();
  for (const m of iliskiler.matchAll(/<(?:\w+:)?Relationship\b([^>]*?)\/?>/g)) {
    const id = xmlOzellik(m[1], "Id");
    const yer = xmlOzellik(m[1], "Target");
    if (id && yer) hedef.set(id, yer.startsWith("/") ? yer.slice(1) : `xl/${yer.replace(/^\.\//, "")}`);
  }
  const sayfalar: { ad: string; yol: string }[] = [];
  for (const m of kitap.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?>/g)) {
    const rid = m[1].match(/\s\w+:id="([^"]*)"/)?.[1];
    const yol = rid ? hedef.get(rid) : undefined;
    if (yol && dosyalar[yol]) sayfalar.push({ ad: varliklariCoz(xmlOzellik(m[1], "name") ?? ""), yol });
  }
  if (sayfalar.length) return sayfalar;
  // No usable workbook map: every worksheet part in number order
  return Object.keys(dosyalar)
    .filter((a) => /^xl\/worksheets\/sheet\d+\.xml$/.test(a))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]))
    .map((yol, i) => ({ ad: `Sayfa ${i + 1}`, yol }));
}

/**
 * XLSX -> text. Some agencies attach the position table as a spreadsheet. Shared and
 * inline strings, numbers, booleans and dates (by the cell's number format) are read;
 * formulas give their cached value. Every sheet is read, hidden ones too.
 */
export function xlsxMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const dosyalar = unzipSync(new Uint8Array(veri), {
    filter: (f) => /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(f.name),
  });
  const ortak = dosyalar["xl/sharedStrings.xml"]
    ? Array.from(strFromU8(dosyalar["xl/sharedStrings.xml"]).matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g), (m) => xlsxDizgi(m[1] ?? ""))
    : [];
  const bicimler = xlsxBicimleri(dosyalar["xl/styles.xml"] ? strFromU8(dosyalar["xl/styles.xml"]) : undefined);
  const kitap = dosyalar["xl/workbook.xml"] ? strFromU8(dosyalar["xl/workbook.xml"]) : "";
  const tarih1904 = /<(?:\w+:)?workbookPr\b[^>]*\sdate1904="(?:1|true)"/.test(kitap);

  const bolumler: string[] = [];
  for (const { ad, yol } of xlsxSayfalari(dosyalar)) {
    const xml = strFromU8(dosyalar[yol]);
    const satirlar: string[][] = [];
    for (const r of xml.matchAll(/<(?:\w+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
      const satir: string[] = [];
      let sonraki = 0;
      for (const c of (r[1] ?? "").matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        const sutun = sutunNo(xmlOzellik(c[1], "r")) ?? sonraki;
        sonraki = sutun + 1;
        const ic = c[2] ?? "";
        const tip = xmlOzellik(c[1], "t") ?? "n";
        const v = ic.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
        let metin = "";
        if (tip === "inlineStr") metin = xlsxDizgi(ic.match(/<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/)?.[1] ?? "");
        else if (v === undefined) metin = "";
        else if (tip === "s") metin = ortak[Number(v)] ?? "";
        else if (tip === "b") metin = v.trim() === "1" ? "DOĞRU" : "YANLIŞ";
        else if (tip === "str" || tip === "e") metin = xmlDuzMetin(v);
        else if (tip === "d") metin = xmlDuzMetin(v);
        else {
          const sayi = Number(v);
          const bicim = bicimler[Number(xmlOzellik(c[1], "s") ?? 0)];
          if (!Number.isFinite(sayi)) metin = xmlDuzMetin(v);
          else if (bicim === "tarih" || bicim === "saat") metin = xlsxTarih(sayi, tarih1904, bicim === "saat");
          else if (bicim === "yuzde") metin = `%${parseFloat((sayi * 100).toPrecision(12))}`;
          // 17 significant digits in the file ("70.599999999999994") -> "70.6"
          else metin = String(parseFloat(sayi.toPrecision(15)));
        }
        satir[sutun] = metin;
      }
      satirlar.push(satir);
    }
    const metin = tabloSatirlari(satirlar);
    if (metin.length) bolumler.push(`### ${ad}\n${metin.join("\n")}`);
  }
  return metniToparla(bolumler.join("\n\n"));
}

/** Text of one OpenDocument fragment (paragraphs, spaces, tabs, line breaks), whitespace kept for lines */
function odfParcaMetni(xml: string): string {
  return varliklariCoz(
    xml
      .replace(/<text:s\b([^>]*)\/>/g, (_, o: string) => " ".repeat(Math.min(Number(xmlOzellik(o, "text:c") ?? 1) || 1, 100)))
      .replace(/<text:tab\b[^>]*\/>/g, " ")
      .replace(/<text:line-break\b[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, "")
  );
}

/** Repeating a non-empty spreadsheet row beyond this is shown once with a count (identical rows add nothing) */
const ODS_TEKRAR_TAVANI = 1000;

/** ODS -> text, same layout as xlsxMetni. The cell's <text:p> is its displayed value (dates and numbers formatted) */
export function odsMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const xml = unzipSync(new Uint8Array(veri), { filter: (f) => f.name === "content.xml" })["content.xml"];
  if (!xml) return "";
  const icerik = strFromU8(xml).replace(/<office:annotation\b[\s\S]*?<\/office:annotation>/g, "");
  const bolumler: string[] = [];
  for (const t of icerik.matchAll(/<table:table(?=[\s>])([^>]*)>([\s\S]*?)<\/table:table>/g)) {
    const satirlar: string[][] = [];
    for (const r of t[2].matchAll(/<table:table-row(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-row>)/g)) {
      const satir: string[] = [];
      let sutun = 0;
      for (const c of (r[2] ?? "").matchAll(/<table:(?:covered-)?table-cell(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/g)) {
        const tekrar = Math.max(1, Number(xmlOzellik(c[1], "table:number-columns-repeated") ?? 1) || 1);
        const paragraflar = Array.from((c[2] ?? "").matchAll(/<text:(?:p|h)\b[^>]*?(?:\/>|>([\s\S]*?)<\/text:(?:p|h)>)/g), (p) =>
          odfParcaMetni(p[1] ?? "").replace(/\s+/g, " ").trim()
        ).filter(Boolean);
        const metin = paragraflar.join(" ") || (xmlOzellik(c[1], "office:value") ?? "");
        // An empty run (often thousands of columns to the sheet's edge) only moves the column
        if (metin) for (let i = 0; i < tekrar; i++) satir[sutun + i] = metin;
        sutun += tekrar;
      }
      const tekrar = Math.max(1, Number(xmlOzellik(r[1], "table:number-rows-repeated") ?? 1) || 1);
      if (tekrar <= ODS_TEKRAR_TAVANI) for (let i = 0; i < tekrar; i++) satirlar.push(satir);
      else if (satir.some(Boolean)) satirlar.push([...satir, `(bu satır ${tekrar} kez tekrarlanıyor)`]);
    }
    const metin = tabloSatirlari(satirlar);
    if (metin.length) bolumler.push(`### ${varliklariCoz(xmlOzellik(t[1], "table:name") ?? "")}\n${metin.join("\n")}`);
  }
  return metniToparla(bolumler.join("\n\n"));
}

/**
 * ODT -> text: body paragraphs and tables (" | " cells), footnotes/endnotes after the body
 * (the reference stays as "[dipnot N]"), then headers and footers from styles.xml, deduplicated.
 */
export function odtMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const dosyalar = unzipSync(new Uint8Array(veri), { filter: (f) => f.name === "content.xml" || f.name === "styles.xml" });
  if (!dosyalar["content.xml"]) return "";
  const notlar: string[] = [];
  const blokMetni = (xml: string) =>
    metniToparla(
      odfParcaMetni(
        xml
          .replace(/<\/text:p>(\s*<\/table:table-cell>)/g, "$1")
          .replace(/<\/table:table-cell>/g, " | ")
          .replace(/<\/table:table-row>/g, "\n")
          .replace(/<\/text:(?:p|h)>/g, "\n")
      )
    ).replace(/(?: ?\|)+(?=\n|$)/g, "");
  const govdeXml = strFromU8(dosyalar["content.xml"])
    // Tracked deletions and comments are not part of the text
    .replace(/<text:tracked-changes\b[\s\S]*?<\/text:tracked-changes>/g, "")
    .replace(/<office:annotation\b[\s\S]*?<\/office:annotation>/g, "")
    .replace(
      /<text:note(?=[\s>])([^>]*)>\s*<text:note-citation\b[^>]*>([\s\S]*?)<\/text:note-citation>\s*<text:note-body>([\s\S]*?)<\/text:note-body>\s*<\/text:note>/g,
      (_, o: string, atif: string, govde: string) => {
        const etiket = `${/text:note-class="endnote"/.test(o) ? "sonnot" : "dipnot"} ${xmlDuzMetin(atif)}`;
        const metin = blokMetni(govde);
        if (metin) notlar.push(`[${etiket}] ${metin}`);
        return ` [${etiket}]`;
      }
    );
  const govde = blokMetni(govdeXml.match(/<office:body\b[^>]*>([\s\S]*?)<\/office:body>/)?.[1] ?? govdeXml);
  const ustAlt: string[] = [];
  const stiller = dosyalar["styles.xml"] ? strFromU8(dosyalar["styles.xml"]) : "";
  for (const m of stiller.matchAll(/<style:(header|footer)(-left|-first)?(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/style:\1\2>)/g)) {
    const metin = blokMetni(m[3] ?? "");
    if (metin && !ustAlt.includes(metin) && !govde.includes(metin)) ustAlt.push(metin);
  }
  const parcalar = [govde];
  if (notlar.length) parcalar.push(`### Dipnotlar\n${notlar.join("\n")}`);
  if (ustAlt.length) parcalar.push(`### Üst ve alt bilgi\n${ustAlt.join("\n")}`);
  return metniToparla(parcalar.filter(Boolean).join("\n\n"));
}

// RTF groups that hold no body text (fonts, styles, pictures, field codes…).
// Anything inside them would otherwise leak into the output as font names etc.
const RTF_GOVDE_DISI = new Set([
  "fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "headerl", "headerr", "headerf",
  "footer", "footerl", "footerr", "footerf", "footnote", "listtable", "listoverridetable", "rsidtbl",
  "generator", "fldinst", "themedata", "colorschememapping", "latentstyles", "datastore", "xmlnstbl",
  "pgdsctbl", "filetbl", "revtbl", "bkmkstart", "bkmkend", "nonshppict", "shpinst", "template", "operator",
]);
const RTF_SOZCUK: Record<string, string> = {
  par: "\n", line: "\n", row: "\n", sect: "\n", page: "\n",
  cell: " | ", nestcell: " | ", // table cells, same separator as docxMetni
  tab: " ", emspace: " ", enspace: " ", qmspace: " ",
  endash: "-", emdash: "-", bullet: "•",
  lquote: "'", rquote: "'", ldblquote: '"', rdblquote: '"',
};

/**
 * RTF -> plain text. Some municipalities attach the announcement as .rtf
 * (İzmir Büyükşehir zabıta, 478532; measured 12.11.2026: 257 KB file, ~30k
 * characters of text, the rest is formatting). \'xx bytes are decoded as
 * windows-1254 regardless of \ansicpg: Turkish Word files often declare 1252
 * and mark Turkish only per font (\fcharset162), and the two code pages differ
 * only in the six Turkish letters.
 */
export function rtfMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const s = Buffer.from(veri).toString("latin1");
  if (!s.startsWith("{\\rtf")) return "";
  const cp1254 = new TextDecoder("windows-1254");
  const parcalar: string[] = [];
  let baytlar: number[] = [];
  const baytlariBosalt = () => {
    if (baytlar.length) {
      parcalar.push(cp1254.decode(new Uint8Array(baytlar)));
      baytlar = [];
    }
  };
  // Per group: is it skipped, and how many fallback characters follow a \uN
  const yigin: { atla: boolean; uc: number }[] = [];
  let atla = false;
  let uc = 1;
  let ucAtla = 0; // fallback characters still to drop after a \uN
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "{") {
      yigin.push({ atla, uc });
      i++;
    } else if (c === "}") {
      const ust = yigin.pop();
      if (ust) ({ atla, uc } = ust);
      ucAtla = 0;
      i++;
    } else if (c === "\\") {
      const sonraki = s[i + 1];
      if (sonraki === "'") {
        const bayt = parseInt(s.slice(i + 2, i + 4), 16);
        i += 4;
        if (ucAtla > 0) ucAtla--;
        else if (!atla && !isNaN(bayt)) baytlar.push(bayt);
      } else if (sonraki !== undefined && /[a-zA-Z]/.test(sonraki)) {
        const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(s.slice(i + 1, i + 50))!;
        i += 1 + m[0].length;
        const ad = m[1];
        if (ad === "bin") {
          i += Math.max(0, Number(m[2] ?? 0)); // raw binary payload
        } else if (RTF_GOVDE_DISI.has(ad)) {
          atla = true;
        } else if (ad === "uc") {
          uc = Number(m[2] ?? 1);
        } else if (ad === "u" && m[2] !== undefined) {
          if (!atla) {
            baytlariBosalt();
            const kod = Number(m[2]);
            parcalar.push(String.fromCharCode(kod < 0 ? kod + 65536 : kod));
          }
          ucAtla = uc;
        } else if (!atla && RTF_SOZCUK[ad] !== undefined) {
          baytlariBosalt();
          parcalar.push(RTF_SOZCUK[ad]);
        }
      } else {
        // Control symbol: \* marks an optional destination, \\ \{ \} are literals
        i += 2;
        if (sonraki === "*") atla = true;
        else if (sonraki === "~") {
          if (!atla) baytlar.push(0x20);
        } else if (sonraki === "\\" || sonraki === "{" || sonraki === "}") {
          if (ucAtla > 0) ucAtla--;
          else if (!atla) baytlar.push(sonraki.charCodeAt(0));
        } else if (sonraki === "\n" || sonraki === "\r") {
          if (!atla) baytlar.push(0x0a); // backslash-newline is \par
        }
      }
    } else {
      i++;
      if (c === "\r" || c === "\n") continue; // line breaks in the file carry no meaning
      if (ucAtla > 0) ucAtla--;
      else if (!atla) baytlar.push(c.charCodeAt(0));
    }
  }
  baytlariBosalt();
  return metniToparla(parcalar.join(""));
}

/** Same limit as KISA_ACIKLAMA in worker/degerlendir.ts: below it the scorer treats the text as a stub */
const YETERLI_UZUNLUK = 300;

// Words at least one of which every real intake announcement contains (position,
// KPSS, education, application, requirements). Written without Turkish letters;
// the text is folded the same way before matching. Substring match on purpose:
// "şartları", "başvurular", "alımı" all count, which keeps the check conservative.
const ILAN_SOZCUKLERI = ["alim", "sart", "kpss", "ogrenim", "mezun", "basvuru", "kadro", "pozisyon"];

/** Lowercase (Turkish rules) and fold Turkish letters and other diacritics to ASCII */
export function katla(metin: string): string {
  return metin
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

/**
 * True when text extracted from an announcement file cannot stand in for the
 * announcement itself. Some PDFs have a text layer only for a header line and the
 * body is an image (Kalkınma Ajansı, 09.12.2026: 59-65 characters such as
 * "PERSONEL ALIM İLANI 10570/1-1"); passing that on looks to the scorer like an
 * ad that says nothing, instead of one that could not be read.
 *
 * Insufficient means: shorter than YETERLI_UZUNLUK characters after collapsing
 * whitespace, OR none of ILAN_SOZCUKLERI appears anywhere (case and diacritics
 * ignored). Kept deliberately loose so a real announcement is never discarded.
 */
export function metinYetersizMi(metin: string): boolean {
  const duz = metin.replace(/\s+/g, " ").trim();
  if (duz.length < YETERLI_UZUNLUK) return true;
  const katli = katla(duz);
  return !ILAN_SOZCUKLERI.some((s) => katli.includes(s));
}

/** Collapses whitespace and blank lines so the text fits the model's character budget */
export function metniToparla(metin: string): string {
  return metin
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

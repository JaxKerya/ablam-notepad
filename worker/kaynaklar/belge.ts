// Plain-text extraction from announcement attachments (PDF and DOCX).
//
// Public-sector sources (Kamu İlan, Yerel Yönetimler) publish the actual
// announcement — position, KPSS score type, education requirement — only in an
// attached file; the list title ("16 SÖZLEŞMELİ PERSONEL ALACAK") does not say
// whether the job fits. The scoring model needs this text.

import { unzipSync, strFromU8 } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";
import { anthropicAcikMi, anthropicPdfOku } from "../../lib/ai-anthropic";
import { varliklariCoz } from "./http";

/** First line of a text Claude transcribed from a scanned PDF; tells the scorer and the reader where it came from */
export const GORSEL_PDF_NOTU = "[Bu metin taranmış PDF görüntüsünden okundu; tablo ve sayılarda okuma hatası olabilir, ilanın aslından doğrula.]";

const GORSEL_PDF_TALIMATI = `Bu PDF bir Türk kamu kurumunun personel alım ilanı; sayfalar taranmış görüntü.
İlanın metnini olduğu gibi Türkçe yaz: başlıklar, kadro/pozisyon tabloları, öğrenim ve KPSS şartları, tarihler, başvuru yeri ve istenen belgeler.
Tabloları satır satır yaz, hücreleri " | " ile ayır. Okuyamadığın yere [okunamadı] yaz.
Yorum, özet ya da açıklama ekleme; yalnızca metni yaz.`;

/**
 * Reads a scanned announcement PDF with Claude (no text layer, so unpdf finds
 * nothing). Returns the text with GORSEL_PDF_NOTU on top, or null when the
 * Anthropic route is off or the call fails: the caller then keeps its
 * "scanned, unreadable" note as before. Only the user's own model credit is spent.
 */
export async function gorselPdfOku(
  veri: ArrayBuffer | Uint8Array,
  log: (m: string) => void,
  etiket: string,
  /** Shorter transcripts are treated as failed reads; a cancellation notice is legitimately short */
  enAzKarakter = 200
): Promise<string | null> {
  if (!anthropicAcikMi()) return null;
  const model = process.env.AI_PDF_MODEL?.trim() || process.env.AI_GRADE_MODEL?.trim() || "anthropic/claude-opus-5.5";
  try {
    const { metin, maliyetUsd } = await anthropicPdfOku({
      model,
      pdf: veri instanceof Uint8Array ? veri : new Uint8Array(veri),
      talimat: GORSEL_PDF_TALIMATI,
      effort: "low",
      // A long scan takes minutes to transcribe (Doğa Koruma, 10.12.2026: ~52k
      // characters, just under 3 min; the default 180 s aborted it once)
      timeoutMs: 420_000,
    });
    const temiz = metniToparla(metin);
    log(`${etiket}: taranmış PDF görüntüden okundu (${temiz.length} karakter, $${maliyetUsd.toFixed(4)})`);
    return temiz.length >= enAzKarakter ? `${GORSEL_PDF_NOTU}\n${temiz}` : null;
  } catch (e) {
    log(`${etiket}: taranmış PDF okunamadı: ${(e as Error).message}`);
    return null;
  }
}

/** Larger files are skipped: announcements are a few pages, huge files are scans or bundles */
const EN_BUYUK_BAYT = 8 * 1024 * 1024;
/** Claude's PDF input limit as used by gorselPdfOku (lib/ai-anthropic.ts PDF_EN_BUYUK_BAYT) */
const GORSEL_EN_BUYUK_BAYT = 20 * 1024 * 1024;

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

export type BelgeTuru = "pdf" | "docx" | "xlsx" | "rtf" | "ole" | "resim" | "html" | "bilinmiyor";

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
  /** Readable text; "" unless durum is okundu or gorselOkundu. A Claude transcript starts with GORSEL_PDF_NOTU */
  metin: string;
  sayfa?: number;
  /** Short reason for the log when no text came out */
  neden?: string;
}

/**
 * Reads one downloaded file of any supported type. A scanned PDF (by the role's
 * rule) or a PDF too large for the text path goes to Claude when gorselIzinli;
 * otherwise its fragment is NOT returned, so a header line never stands in for
 * the announcement. Never throws for an unreadable file; the reason comes back.
 */
export async function belgeOku(
  veri: ArrayBuffer | Uint8Array,
  secenek: { rol: BelgeRolu; etiket: string; log: (m: string) => void; gorselIzinli: boolean }
): Promise<BelgeSonucu> {
  const bayt = veri instanceof Uint8Array ? veri : new Uint8Array(veri);
  const tur = belgeTuru(bayt);
  const tampon = () => bayt.buffer.slice(bayt.byteOffset, bayt.byteOffset + bayt.byteLength) as ArrayBuffer;
  try {
    if (tur === "pdf") {
      let sayfa: number | undefined;
      let neden: string;
      if (bayt.byteLength > GORSEL_EN_BUYUK_BAYT) return { durum: "buyuk", tur, metin: "", neden: `${Math.round(bayt.byteLength / 1e6)} MB` };
      if (bayt.byteLength <= EN_BUYUK_BAYT) {
        const { sayfalar, toplamSayfa } = await pdfSayfalari(bayt);
        sayfa = toplamSayfa;
        if (!taranmisMi(sayfalar, secenek.rol)) return { durum: "okundu", tur, metin: metniToparla(sayfalar.join("\n")), sayfa };
        neden = "taranmış görüntü";
      } else {
        neden = `${Math.round(bayt.byteLength / 1e6)} MB, metin yolu için büyük`;
      }
      if (secenek.gorselIzinli) {
        const okunan = await gorselPdfOku(bayt, secenek.log, secenek.etiket, secenek.rol === "duyuru" ? 30 : 200);
        if (okunan) return { durum: "gorselOkundu", tur, metin: okunan, sayfa };
      }
      return { durum: neden.startsWith("taranmış") ? "taranmis" : "buyuk", tur, metin: "", sayfa, neden };
    }
    if (tur === "docx" || tur === "rtf") {
      const metin = tur === "docx" ? docxMetni(tampon()) : rtfMetni(tampon());
      return metin ? { durum: "okundu", tur, metin } : { durum: "bos", tur, metin: "", neden: "metin çıkmadı" };
    }
    const neden =
      tur === "html"
        ? `dosya yerine sayfa geldi${(() => {
            const baslik = Buffer.from(bayt.subarray(0, 4000)).toString("utf8").match(/<title[^>]*>([^<]*)/i)?.[1]?.trim();
            return baslik ? ` ("${baslik.slice(0, 60)}")` : "";
          })()}`
        : tur === "ole"
          ? "eski Word (.doc) biçimi okunamıyor"
          : `${tur} biçimi okunmuyor`;
    return { durum: "desteklenmiyor", tur, metin: "", neden };
  } catch (e) {
    return { durum: "bos", tur, metin: "", neden: (e as Error).message.slice(0, 120) };
  }
}

/** DOCX is a zip; the body text lives in word/document.xml */
export function docxMetni(veri: ArrayBuffer): string {
  if (veri.byteLength > EN_BUYUK_BAYT) return "";
  const dosyalar = unzipSync(new Uint8Array(veri), { filter: (f) => f.name === "word/document.xml" });
  const xml = dosyalar["word/document.xml"];
  if (!xml) return "";
  const metin = strFromU8(xml)
    .replace(/<w:tab\/>/g, " ")
    .replace(/<\/w:tc>/g, " | ") // table cells, so a requirements table stays readable
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return metniToparla(varliklariCoz(metin));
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

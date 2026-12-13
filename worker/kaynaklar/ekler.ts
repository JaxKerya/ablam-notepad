// Shared attachment reading for the public-sector sources.
//
// Most public announcements put the decisive facts in attached files, not in the
// page: Kariyer Kapısı's position tables (7 of 10 ads with text had 1-6 PDFs,
// none read before 10.12.2026), Adalet's Ek-1 title/quota tables and "Özel Şartlar",
// ilan.gov.tr's files[] DOCX (İçişleri: 529 posts, 121k characters). This module
// takes a source's attachment links and returns ad text sections:
//
// 1. normalise and dedupe the links (the same link appears up to 7 times);
// 2. classify each by its name: personal-data lists (results, candidate lists) are
//    never downloaded and their address is not stored; everything else is read:
//    requirements and tables first, forms and regulations last (a "Personel Alım
//    Esasları" or "Başvuru Formu ve Şartlar" file can hold real requirements);
// 3. download in order with the polite pause, read with belgeOku (scans of any read
//    class go to Claude). The per-ad file, scan and time limits are generous safety
//    ceilings no real ad reaches, not content rules; hitting one logs GUVENLIK_TAVANI;
// 4. aciklamaKur joins the sections in priority order, whole, and drops
//    near-duplicates (the same announcement as page text, DOCX and PDF) while keeping
//    every line the dropped copy has and the kept one lacks. Nothing is cut below the
//    technical safety ceiling (lib/kariyer-prompts.ts ILAN_MODEL_SINIRI, 1,000,000
//    characters, near the scoring model's 1M-token context). Only an ad over that
//    ceiling is shrunk; that cut leaves a visible "[… N karakter kısaltıldı]", is
//    listed in a note line and logs GUVENLIK_TAVANI.
//
// Measured for the design (10.12.2026, research run over the six sources):
// attachments are 40 KB-2 MB text PDFs or DOCX, 0 of ~60 scanned outside Kamu İlan /
// İŞKUR Kamu, 1-6 per ad; position tables run 171 to 121,000 characters.

import { siralamaOlcusuz, sonucaGoreAlimMi } from "../../lib/kariyer";
import { guvenlikTavaninaKes, ILAN_MODEL_SINIRI } from "../../lib/kariyer-prompts";
import { belgeOku, katla, metniToparla, type BelgeDurumu, type BelgeRolu, type BelgeTuru } from "./belge";
import { getir, nazikBekle, varliklariCoz } from "./http";

export type EkSinifi = "kisisel" | "form" | "mevzuat" | "sart" | "tablo" | "ilan" | "kilavuz" | "diger";

export interface EkAdayi {
  url: string;
  /** Link text or the source's own name for the file */
  ad: string;
  /** A few words around the link (Kariyer Kapısı writes "Pozisyon tablosu için tıklayınız") */
  baglam?: string;
  /** The source's own classification, when it knows better than the name */
  sinif?: EkSinifi;
  /** The file is the announcement itself (default: an annex) */
  rol?: BelgeRolu;
}

/** One block of an ad's text; aciklamaKur orders, trims and dedupes them */
export interface Bolum {
  /** "## Ek: …" heading, or empty for the source's own text */
  baslik?: string;
  metin: string;
  /** Lower comes first */
  oncelik: number;
  /**
   * Most characters this block may take. The attachment classes use the safety ceiling
   * (EK_TAVANI); a smaller value cuts the block, with a marker and a GUVENLIK_TAVANI log
   */
  tavan: number;
  /** Only when the whole ad is over the safety ceiling: lower-priority blocks shrink down to this */
  enAz?: number;
  /**
   * Never merged with another section as a near-duplicate: sibling position texts that
   * differ only in the decisive line ("Önlisans, KPSS P93 en az 60"), or a cancellation
   * notice that quotes the announcement
   */
  ayriTut?: boolean;
}

export interface EkKaydi {
  ad: string;
  /** Not kept for personal-data lists */
  url?: string;
  sinif: EkSinifi;
  tur?: BelgeTuru;
  durum: BelgeDurumu | "atlandi" | "sinir" | "indirilemedi";
  karakter?: number;
  neden?: string;
}

/**
 * Technical safety ceiling for the whole ad text: what the scorer may be sent
 * (lib/kariyer-prompts.ts ilanMetni). 1,000,000 characters, near the model's capacity;
 * no real ad reaches it.
 */
export const MODEL_GORUNUR = ILAN_MODEL_SINIRI;
/**
 * What is stored (kariyer_ilanlar.aciklama): the same ceiling. aciklamaKur already keeps
 * the text within it; this is the backstop for a source that hands over more. The scorer
 * applies the same ceiling, so a stored text is never cut a second time.
 */
export const SAKLAMA_SINIRI = MODEL_GORUNUR;

/**
 * Order in the ad text and largest size of each class (characters). Since 12.12.2026 every
 * read class may take the whole safety ceiling: no class cap cuts a real attachment (at
 * 10,000 / 8,000 a 17.8k requirements PDF lost the row of the post being judged, Adalet's
 * 56k Ek-1 lost İstanbul and İzmir; later 40k/12k/8k caps still cut tables and guides).
 * Forms and regulations are read too, last: "Personel Alım Esasları" and "Beyan / Başvuru
 * şartları" files can carry real requirements. Personal-data lists are never downloaded.
 */
export const EK_ONCELIGI: Record<EkSinifi, number> = { ilan: 20, sart: 30, tablo: 40, kilavuz: 60, diger: 70, form: 90, mevzuat: 90, kisisel: 99 };
export const EK_TAVANI: Record<EkSinifi, number> = {
  ilan: MODEL_GORUNUR,
  sart: MODEL_GORUNUR,
  tablo: MODEL_GORUNUR,
  kilavuz: MODEL_GORUNUR,
  diger: MODEL_GORUNUR,
  form: MODEL_GORUNUR,
  mevzuat: MODEL_GORUNUR,
  kisisel: 0,
};
/** Privacy: lists that name other people are never downloaded and their address is not kept */
const OKUNMAYAN = new Set<EkSinifi>(["kisisel"]);
/** Classes sent to Claude for a transcription when scanned: every class that is read */
const GORSEL_DEGER = new Set<EkSinifi>(["ilan", "sart", "tablo", "kilavuz", "diger", "form", "mevzuat"]);

/**
 * Safety ceilings of ekleriOku, far above any measured ad (1-8 files, 0-1 scans): they guard
 * a runaway page, not the content. Hitting one logs GUVENLIK_TAVANI.
 */
const EN_COK_DOSYA = 40;
const EN_COK_GORSEL = 20;
const EK_SURESI_MS = 30 * 60_000;
const INDIRME_SURESI_MS = 180_000;
/** Attachment records returned (and stored in ham.ekler) */
const EN_COK_KAYIT = 100;

/** Folded text with separators as spaces: "Sözlü_Sınav-Sonuç.pdf" -> "sozlu sinav sonuc pdf" */
const sadeAd = (metin: string) => katla(metin).replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Names of lists that name candidates: results, call-ups, reserves, rankings. Shared by
 * every source's follow-up check and by ekSinifi, so one list decides what is never
 * downloaded. "Sözlü sınav" and "mülakat" alone are not here: intakes name their exam
 * stages ("Sözlü Sınavla Personel Alım İlanı"); with a result/call-up word they are.
 */
const KISISEL_DESENI = new RegExp(
  [
    "sonuc (listesi|ilani|duyurusu)",
    "(sinav|mulakat|sozlu sinav|yazili sinav|uygulamali sinav|yerlestirme|degerlendirme|nihai|kesin) sonuc",
    "kazanan",
    "hak kazan",
    "asil (ve )?yedek",
    "asil (liste|aday)",
    "yedek (liste|aday)",
    "aday(lar)?(in)? listesi",
    "(cagrilan|cagirilan|katilacak|girecek|davet edilen|basarili|kabul edilen|kabul edilmeyen) aday",
    "cagrilanlar",
    "sinav(a|ina)? (girecek|cagrilan|davet|katilacak)",
    "(sozlu sinava|mulakata|uygulamali sinava) (girecek|cagrilan|katilacak|davet)",
    "basari (sirasi|siralamasi|listesi)",
    "(kesin|nihai|isim|atama|davet|cagri) liste(si|leri)?\\b",
    "puan sirasina gore",
    "kura (cekimi|sonucu)",
    "yerlesen",
    "tercih yerleri",
  ].join("|")
);

/** A title or file name of a results/candidate list (folded match) */
export function kisiselListeMi(metin: string): boolean {
  if (!KISISEL_DESENI.test(sadeAd(metin))) return false;
  // "KPSS Puan Sırasına Göre Sözleşmeli Personel Alım İlanı" is an intake, not a ranking list;
  // a list phrase outside the ranking basis still makes one ("… Alımı Başarılı Adaylar")
  return !sonucaGoreAlimMi(metin) || KISISEL_DESENI.test(siralamaOlcusuz(metin));
}

/**
 * Class from the folded name. First match wins, personal data first: results and
 * candidate lists name other people and are never downloaded (a bare "sonuç" in a
 * file name counts too). Measured names: "Ek-1 Ünvan, sayı, yer ve kontenjan",
 * "Pozisyon Dağılım Tablosu (Ek-1/a)", "Ek-2 Özel Şartlar", "Sağlık Beyan Formu",
 * "Başvuru Kılavuzu", "SINAV İLANI".
 */
export function ekSinifi(metin: string): EkSinifi {
  const s = sadeAd(metin);
  // Except an intake's ranking basis: "KPSS sonuçlarına göre alım tablosu" is the table.
  // Checked without that phrase, so "… Sonuçlarına Göre Alım Nihai Liste" stays personal.
  const kisiselAd = (m: string) => KISISEL_DESENI.test(m) || /sonuc/.test(m);
  if (kisiselAd(s) && (!sonucaGoreAlimMi(s) || kisiselAd(siralamaOlcusuz(s)))) return "kisisel";
  // \b: not "platform", "performans"
  if (/\bform|beyan|dilekce|taahhut|ozgecmis|basvuru bilgi|mal bildirim|etik sozlesme|acik riza|aydinlatma metni|kvkk|klavye/.test(s)) return "form";
  // Folded suffixes change the stem ("yönetmeliği" -> "yonetmeligi"). No "kanun": the text
  // around a table link often cites "657 sayılı Kanun", which must not hide the table
  if (/yonetmeli[gk]|yonerge|esaslar|genelge/.test(s)) return "mevzuat";
  if (/ozel sart|aranan sart|nitelik|ogrenim (durumu|sart)|basvuru sart|genel sart/.test(s)) return "sart";
  // An announcement file that names its posts ("Zabıta Memuru Kadrosu Alım İlanı") is the
  // announcement, not a table; \b keeps "çağrılan" from reading as "ilan"
  const ilan = /\bilan|\bduyuru/.test(s);
  if (ilan && !/tablo|kontenjan|dagilim|\bek ?1\b/.test(s)) return "ilan";
  if (/tablo|kontenjan|dagilim|kadro|pozisyon|unvan|sayi (ve )?yer|ekli liste|alim yapilacak|bolumler|\bek ?1\b/.test(s)) return "tablo";
  if (ilan) return "ilan";
  if (/kilavuz|takvim|kriter|degerlendirme|puanlama|istenen belge|sinav konu/.test(s)) return "kilavuz";
  return "diger";
}

/** "tıklayınız", "indir" and the like say nothing; the file name is used instead */
const ANLAMSIZ_AD = /^(t[ıi]kla(y[ıi]n[ıi]z|y[ıi]n)?|buraya t[ıi]klay[ıi]n[ıi]z|indir|ek|dosya|link|ba[gğ]lant[ıi])\.?$/i;

function dosyaAdi(url: URL): string {
  const son = url.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(son).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ").trim();
  } catch {
    return son;
  }
}

/** Extensions belgeOku reads */
const OKUNAN_UZANTI = /\.(pdf|docx?|rtf|xlsx?|odt|ods)$/i;
/**
 * Files no reader handles (an ad posted as a picture, an archive, a slide deck). They are
 * accepted so the ad text lists them as unread ("okunamadı: …", a gap for lib/kariyer.ts
 * EKSIK_NOTU) instead of losing them without a trace; they are not downloaded.
 */
const RESIM_UZANTI = /\.(jpe?g|png|tiff?)$/i;
const KAYIT_UZANTI = /\.(jpe?g|png|tiff?|zip|rar|7z|pptx?)$/i;

/** Why a recorded-only file is not read, from its extension; undefined for a readable one */
function okunmayanBicim(url: URL): string | undefined {
  const uzanti = KAYIT_UZANTI.exec(url.pathname)?.[1]?.toLowerCase();
  if (!uzanti) return undefined;
  if (RESIM_UZANTI.test(url.pathname)) return `.${uzanti} resim dosyası, görüntü okunmuyor`;
  if (/^(zip|rar|7z)$/.test(uzanti)) return `.${uzanti} arşiv dosyası açılmıyor`;
  return `.${uzanti} sunum dosyası okunmuyor`;
}

/**
 * Link -> URL, or null when it is not a file worth fetching. Cleans what the
 * sources write: entities, NBSP, "http://https://…", spaces and Turkish letters
 * in paths (new URL encodes them), mailto and page links. Readable files and the
 * recorded-only ones (KAYIT_UZANTI) pass.
 */
export function ekAdresi(ham: string, taban?: string, uzantisizKabul = false): URL | null {
  const temiz = varliklariCoz(ham)
    .replace(/[ ​]/g, " ")
    .trim()
    .replace(/^https?:\/\/(?=https?:\/\/)/i, "");
  if (!temiz || /^(mailto|javascript|tel):/i.test(temiz) || temiz.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(temiz, taban);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username) return null; // "http://bilgi@tanoba.bel.tr" is an e-mail address
  if (!uzantisizKabul && !OKUNAN_UZANTI.test(url.pathname) && !KAYIT_UZANTI.test(url.pathname)) return null;
  return url;
}

export interface EkOkumaAyari {
  etiket: string;
  log: (m: string) => void;
  /** Download; default getir with a 180 s timeout */
  indir?: (url: string) => Promise<ArrayBuffer>;
  /** Base for relative links */
  taban?: string;
  /** Accept links without a file extension (a source that knows its links are files) */
  uzantisizKabul?: boolean;
  /** Downloads per ad, a safety ceiling (default 40) */
  enCokDosya?: number;
  /** Claude transcriptions per ad, a safety ceiling (default 20) */
  enCokGorsel?: number;
  /** Stop starting downloads after this long, a safety ceiling (default 30 min) */
  sureMs?: number;
  /** Per-class overrides; a tavan below the safety ceiling cuts that class (with a marker and log) */
  tavan?: Partial<Record<EkSinifi, number>>;
  oncelik?: Partial<Record<EkSinifi, number>>;
}

export interface EkOkumaSonucu {
  bolumler: Bolum[];
  kayit: EkKaydi[];
  /** One line for the end of the ad text: what was attached and what was not read */
  ozetSatiri: string;
  /** Some attachment could not be read (scan, unsupported, download error) */
  eksikVar: boolean;
}

const SINIF_ADI: Record<EkSinifi, string> = {
  kisisel: "liste", form: "form", mevzuat: "mevzuat", sart: "şartlar", tablo: "tablo", ilan: "ilan", kilavuz: "kılavuz", diger: "ek",
};

/** Downloads and reads a source's attachments; see the module comment */
export async function ekleriOku(adaylar: EkAdayi[], ayar: EkOkumaAyari): Promise<EkOkumaSonucu> {
  const enCokDosya = ayar.enCokDosya ?? EN_COK_DOSYA;
  let gorselKalan = ayar.enCokGorsel ?? EN_COK_GORSEL;
  const sureMs = ayar.sureMs ?? EK_SURESI_MS;
  const indir = ayar.indir ?? (async (u: string) => (await getir(u, {}, INDIRME_SURESI_MS)).arrayBuffer());

  // 1. Normalise, dedupe, name, classify
  const gorulen = new Set<string>();
  const ogeler: { url: URL; ad: string; sinif: EkSinifi; rol: BelgeRolu; sira: number }[] = [];
  for (const a of adaylar) {
    const url = ekAdresi(a.url, ayar.taban, ayar.uzantisizKabul);
    if (!url) continue;
    const anahtar = url.href.toLocaleLowerCase("tr");
    if (gorulen.has(anahtar)) continue;
    gorulen.add(anahtar);
    const dosya = dosyaAdi(url);
    const ad = metniToparla(a.ad).replace(/\s+/g, " ").slice(0, 120);
    const gorunen = !ad || ANLAMSIZ_AD.test(ad) ? dosya : ad;
    let sinif = a.sinif ?? ekSinifi(`${ad} ${dosya}`);
    if (!a.sinif && sinif === "diger" && a.baglam) {
      // An unnamed link ("tıklayınız") whose sentence names a candidate list is that
      // list. Only the specific list names count here: an intake's text often says
      // "sonuçlar ilan edilecektir", which must not hide a table.
      if (kisiselListeMi(a.baglam)) sinif = "kisisel";
      else {
        // Otherwise the context may only move a file up the reading order: a sentence
        // before the link often cites "… Esaslar" or a form, which must not push a
        // table to the end
        const b = ekSinifi(a.baglam);
        if (b === "sart" || b === "tablo" || b === "ilan" || b === "kilavuz") sinif = b;
      }
    }
    // A picture link whose name and context say nothing about the ad is decoration (a
    // gallery photo, a logo), not an attachment
    if (!a.sinif && sinif === "diger" && RESIM_UZANTI.test(url.pathname)) continue;
    ogeler.push({ url, ad: gorunen || "Ek", sinif, rol: a.rol ?? "ek", sira: ogeler.length });
  }

  // 2. Reading order: the announcement itself, requirements, tables, guides, rest, then
  // forms and regulations (a source's priority override counts, so a safety ceiling would
  // hit the least useful files)
  const sira = (s: EkSinifi) => ayar.oncelik?.[s] ?? EK_ONCELIGI[s];
  const sirali = [...ogeler].sort((a, b) => sira(a.sinif) - sira(b.sinif) || a.sira - b.sira);
  const bolumler: Bolum[] = [];
  const kayit: EkKaydi[] = [];
  const bas = Date.now();
  let indirilen = 0;
  let eksikVar = false;
  for (const o of sirali) {
    const temel = { ad: o.ad, sinif: o.sinif, ...(o.sinif === "kisisel" ? {} : { url: o.url.href }) };
    if (OKUNMAYAN.has(o.sinif)) {
      kayit.push({ ...temel, durum: "atlandi" });
      continue;
    }
    const okunmayan = okunmayanBicim(o.url);
    if (okunmayan) {
      eksikVar = true;
      ayar.log(`${ayar.etiket}: ek okunamadı (${o.ad.slice(0, 60)}): ${okunmayan}`);
      kayit.push({ ...temel, durum: "desteklenmiyor", neden: okunmayan });
      continue;
    }
    if (indirilen >= enCokDosya || Date.now() - bas > sureMs) {
      kayit.push({ ...temel, durum: "sinir" });
      continue;
    }
    indirilen++;
    let veri: ArrayBuffer;
    try {
      await nazikBekle();
      veri = await indir(o.url.href);
    } catch (e) {
      eksikVar = true;
      ayar.log(`${ayar.etiket}: ek indirilemedi (${o.ad.slice(0, 60)}): ${(e as Error).message}`);
      kayit.push({ ...temel, durum: "indirilemedi", neden: (e as Error).message.slice(0, 120) });
      continue;
    }
    const gorselIzinli = gorselKalan > 0 && GORSEL_DEGER.has(o.sinif);
    const sonuc = await belgeOku(veri, { rol: o.rol, etiket: `${ayar.etiket} (${o.ad.slice(0, 40)})`, log: ayar.log, gorselIzinli });
    if (sonuc.durum === "gorselOkundu") gorselKalan--;
    // A scan left unread only because this ad used up its Claude transcriptions (the per-ad
    // safety ceiling) is recorded as "sinir". A "buyuk" file keeps its size reason: it is
    // over a byte ceiling whatever the scan count, and worker/yenidenoku.ts has its own rule
    const sinirli = !gorselIzinli && sonuc.durum === "taranmis";
    kayit.push({ ...temel, tur: sonuc.tur, durum: sinirli ? "sinir" : sonuc.durum, karakter: sonuc.metin.length, ...(sonuc.neden ? { neden: sonuc.neden } : {}) });
    if (!sonuc.metin) {
      eksikVar = true;
      ayar.log(`${ayar.etiket}: ek okunamadı (${o.ad.slice(0, 60)}): ${sonuc.neden ?? sonuc.durum}`);
      continue;
    }
    bolumler.push({
      baslik: `## Ek: ${o.ad}`,
      metin: sonuc.metin,
      oncelik: ayar.oncelik?.[o.sinif] ?? EK_ONCELIGI[o.sinif],
      tavan: ayar.tavan?.[o.sinif] ?? EK_TAVANI[o.sinif],
      enAz: 1_500,
    });
  }
  const sinirda = kayit.filter((k) => k.durum === "sinir");
  if (sinirda.length) {
    ayar.log(
      `GUVENLIK_TAVANI: ${ayar.etiket}: ${sinirda.length} ek güvenlik tavanı nedeniyle okunmadı ` +
        `(en çok ${enCokDosya} dosya, ${ayar.enCokGorsel ?? EN_COK_GORSEL} tarama, ${Math.round(sureMs / 60_000)} dk): ` +
        sinirda.map((k) => k.ad.slice(0, 40)).join("; ")
    );
  }
  if (kayit.length > EN_COK_KAYIT) ayar.log(`${ayar.etiket}: ${kayit.length} ek kaydından ilk ${EN_COK_KAYIT} saklanıyor (özet satırı hepsini sayar)`);
  return { bolumler, kayit: kayit.slice(0, EN_COK_KAYIT), ozetSatiri: ekOzeti(kayit), eksikVar };
}

/**
 * "Ekler: Ek-1 Kadro tablosu (okundu); Sağlık Beyan Formu (form, okunmadı: sınır); 2 sonuç/aday
 * listesi okunmadı". A form that was not read keeps the "(form, okunmadı…)" wording for any
 * reason: lib/kariyer.ts KASITLI_ATLAMA does not count it as a gap in the ad text, as before
 * forms were read. An unread regulation or any other class still counts as one.
 */
export function ekOzeti(kayit: EkKaydi[]): string {
  if (!kayit.length) return "";
  const parcalar = kayit
    .filter((k) => k.sinif !== "kisisel")
    .map((k) => {
      const okundu = k.durum === "okundu" || k.durum === "gorselOkundu";
      const neden = k.durum === "sinir" ? "sınır" : k.neden;
      const durum = okundu
        ? "okundu"
        : k.durum === "atlandi" || k.sinif === "form"
          ? `${SINIF_ADI[k.sinif]}, okunmadı${k.durum !== "atlandi" && neden ? `: ${neden}` : ""}`
          : k.durum === "sinir"
            ? "sınır nedeniyle okunmadı"
            : `okunamadı${k.neden ? `: ${k.neden}` : ""}`;
      return `${k.ad} (${durum})`;
    });
  const kisisel = kayit.filter((k) => k.sinif === "kisisel").length;
  if (kisisel) parcalar.push(`${kisisel} sonuç/aday listesi okunmadı`);
  return `Ekler: ${parcalar.join("; ")}`;
}

// ---------------------------------------------------------------------------
// Ad text assembly

/**
 * Word 8-grams of the folded text: near-duplicate detection that ignores layout (DOCX
 * cells vs HTML). List markers ("a)", "ç)", "1.") are dropped: one copy of an
 * announcement keeps them and another does not, which broke every 8-gram across an
 * item boundary (ilan.gov.tr 2299814: two copies of the same text measured 0.899).
 */
function imza(metin: string): Set<string> {
  const sozcukler = katla(metin)
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((s) => s.length > 1 && !/^\d{1,2}$/.test(s));
  const kume = new Set<string>();
  for (let i = 0; i + 8 <= sozcukler.length; i++) kume.add(sozcukler.slice(i, i + 8).join(" "));
  return kume;
}

/** Share of a's 8-grams found in b */
function icerme(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0;
  let ortak = 0;
  for (const s of a) if (b.has(s)) ortak++;
  return ortak / a.size;
}

/** A cut looks back at most this far (or 30 % of a short limit) for a line end */
const SATIR_SONU_ARAMA = 2_000;

/** Cuts at a line end near n and says how much was left out */
export function kes(metin: string, n: number): string {
  if (metin.length <= n) return metin;
  let i = metin.lastIndexOf("\n", n);
  if (i < Math.max(n * 0.7, n - SATIR_SONU_ARAMA)) i = n;
  return `${metin.slice(0, i).trimEnd()}\n[… ${metin.length - i} karakter kısaltıldı]`;
}

/**
 * A section that swallows a duplicate takes over its place and protection: the higher
 * priority, the larger cap and the larger guaranteed size (no enAz = never shrinks),
 * so replacing the page text by a fuller DOCX never makes the announcement shorter.
 */
function devral(kapsayan: Bolum, kopya: Bolum) {
  const korunan = (b: Bolum) => b.enAz ?? Math.min(b.metin.length, b.tavan);
  kapsayan.enAz = Math.max(korunan(kapsayan), korunan(kopya));
  kapsayan.oncelik = Math.min(kapsayan.oncelik, kopya.oncelik);
  kapsayan.tavan = Math.max(kapsayan.tavan, kopya.tavan);
  // "≥ 90 % the same" can still hide the one line that matters: the 8-gram signature
  // ignores 1-2 digit numbers, so sibling copies that differ only in "P3: 70" or
  // "Kontenjan: 5" count as the same. Every line of the dropped copy that the kept one
  // lacks stays, however short and however many (only blank lines are skipped)
  const var_ = new Set(kapsayan.metin.split("\n").map(satirAnahtari));
  const farkli = kopya.metin.split("\n").filter((l) => {
    const a = satirAnahtari(l);
    return a !== "" && !var_.has(a);
  });
  if (farkli.length) {
    kapsayan.metin += `\n[Aynı metnin öbür kopyasında farklı satırlar${kopya.baslik ? ` (${kopya.baslik.replace(/^#+\s*/, "")})` : ""}:]\n${farkli.join("\n")}`;
  }
}

/** A line for comparison: without list markers ("a)", "1."), folded, punctuation as spaces */
function satirAnahtari(satir: string): string {
  return katla(satir.replace(/^\s*(?:[a-zçğıöşü]|\d{1,3})[).-]\s+/i, ""))
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const yaz = (b: Bolum, n: number) => (b.baslik ? `${b.baslik}\n${kes(b.metin, n)}` : kes(b.metin, n));

/** Room kept under the ceiling for the note that lists the shortened sections */
const NOT_PAYI = 400;
/** In the last resort every section keeps at least this much before the rest is shared out */
const KORUNAN_BAS = 600;

/**
 * Over-ceiling fallback only. The floors themselves do not fit (Kariyer Kapısı's position
 * list asks for all of itself, a page for 20,000, each attachment for 1,500): every section gives way in proportion
 * to its floor, after a small head each keeps, so no section disappears and none takes the
 * whole window. A section left with almost nothing still shows its heading and the marker.
 */
function oranlaKucult(taban: number[], butce: number): number[] {
  const bas = taban.map((t) => Math.min(t, KORUNAN_BAS));
  const basToplam = bas.reduce((t, n) => t + n, 0);
  if (basToplam >= butce) return bas.map((n) => Math.floor((n * Math.max(0, butce)) / Math.max(1, basToplam)));
  const artan = taban.map((t, i) => t - bas[i]);
  const artanToplam = artan.reduce((t, n) => t + n, 0);
  const oran = artanToplam ? (butce - basToplam) / artanToplam : 0;
  return bas.map((n, i) => n + Math.floor(artan[i] * oran));
}

const sayi = (n: number) => n.toLocaleString("tr-TR");

/** "[Kısaltılan bölümler: Ek: Nitelik (17.812 → 9.950 karakter); ilan metni (…)]" within NOT_PAYI */
function kisaltmaNotu(sirali: Bolum[], boy: number[]): string {
  const parcalar = sirali.flatMap((b, i) =>
    b.metin.length > boy[i] ? [`${(b.baslik ?? "").replace(/^#+\s*/, "").slice(0, 60) || "ilan metni"} (${sayi(b.metin.length)} → ${sayi(boy[i])} karakter)`] : []
  );
  if (!parcalar.length) return "";
  const bas = "[Kısaltılan bölümler: ";
  let not = "";
  for (let i = 0; i < parcalar.length; i++) {
    const kalan = parcalar.length - i - 1;
    const aday = `${not}${not ? "; " : ""}${parcalar[i]}`;
    if (bas.length + aday.length + (kalan ? 30 : 1) > NOT_PAYI) {
      not += `${not ? "; " : ""}ve ${parcalar.length - i} bölüm daha`;
      break;
    }
    not = aday;
  }
  return `${bas}${not}]`;
}

/**
 * Joins an ad's sections in priority order, whole. A section ≥ 90 % contained in another
 * is dropped; the container takes the higher priority and every line only the dropped
 * copy has (ilan.gov.tr: the files[] DOCX holds the whole page text plus the position
 * tables). Nothing is shortened while the ad fits the technical safety ceiling
 * (MODEL_GORUNUR = SAKLAMA_SINIRI, 1,000,000 characters), which no real ad reaches.
 * Over it, as a fallback, lower-priority sections shrink toward their enAz, and when the
 * floors alone are too many all of them shrink in proportion. Never silently: each cut
 * says how much it left out, every section keeps its heading, a note line names the
 * shortened sections and a GUVENLIK_TAVANI line is logged.
 */
export function aciklamaKur(bolumler: Bolum[], sonSatir = "", log: (m: string) => void = console.warn): string {
  const adaylar = bolumler
    .filter((b) => b.metin.trim())
    .map((b) => ({ ...b, imza: imza(b.metin) }));
  const kalan: typeof adaylar = [];
  // Sections too short to judge (a two-line page, a 170-character table) and those the
  // source keeps apart (ayriTut) are neither dropped nor absorb another section
  const karsilastirilir = (b: (typeof adaylar)[number]) => !b.ayriTut && b.imza.size >= 20;
  // The copy must sit in the part of the container its cap keeps: a position's own text
  // found deep in a 17.8k requirements PDF was dropped, then the PDF was cut at 10k and
  // the position's conditions were gone from both (Kariyer Kapısı, 12.12.2026)
  const kapsar = (kap: (typeof adaylar)[number], kopya: (typeof adaylar)[number]) => {
    if (icerme(kopya.imza, kap.imza) < 0.9) return false;
    const sinir = Math.max(kap.tavan, kopya.tavan);
    return kap.metin.length <= sinir || icerme(kopya.imza, imza(kap.metin.slice(0, sinir))) >= 0.9;
  };
  for (const b of adaylar) {
    if (!karsilastirilir(b)) {
      kalan.push(b);
      continue;
    }
    const kapsayan = kalan.find((k) => karsilastirilir(k) && kapsar(k, b));
    if (kapsayan) {
      devral(kapsayan, b);
      continue;
    }
    for (let i = kalan.length - 1; i >= 0; i--) {
      const k = kalan[i];
      if (karsilastirilir(k) && b.metin.length > k.metin.length && kapsar(b, k)) {
        devral(b, k);
        kalan.splice(i, 1);
      }
    }
    kalan.push(b);
  }
  const sirali = kalan.map((b, i) => ({ b, i })).sort((x, y) => x.b.oncelik - y.b.oncelik || x.i - y.i).map((x) => x.b);
  let boy = sirali.map((b) => Math.min(b.metin.length, b.tavan));
  // Heading, blank line and a possible "[… N karakter kısaltıldı]" line count too, and so
  // do the closing line and the note naming the shortened sections
  const ek = sirali.reduce((t, b) => t + (b.baslik?.length ?? 0) + 40, 0);
  const butce = MODEL_GORUNUR - ek - sonSatir.length - 2 - NOT_PAYI;
  const toplamBoy = () => boy.reduce((t, n) => t + n, 0);
  // Over the ceiling only: shrink from the lowest priority up (the first section too, down
  // to its enAz) until it holds everything; a section without enAz keeps its size here
  const taban = sirali.map((b, i) => Math.min(boy[i], b.enAz ?? boy[i]));
  for (let i = sirali.length - 1; i >= 0 && toplamBoy() > butce; i--) {
    boy[i] = Math.max(taban[i], boy[i] - (toplamBoy() - butce));
  }
  // The floors alone are over the window: before 12.12.2026 the excess went on to the
  // stored-text cut, which silently took the last sections (Kariyer Kapısı's "Genel
  // şartlar", the "Ekler:" line)
  if (toplamBoy() > butce) boy = oranlaKucult(taban, butce);
  const not = kisaltmaNotu(sirali, boy);
  if (not) {
    const toplam = sirali.reduce((t, b) => t + b.metin.length, 0);
    log(`GUVENLIK_TAVANI: ilan metni kısaltıldı (bölümler ${sayi(toplam)} karakter, tavan ${sayi(MODEL_GORUNUR)}): ${not}`);
  }
  const metin = [...sirali.map((b, i) => yaz(b, boy[i])), not, sonSatir].filter(Boolean).join("\n\n");
  return guvenlikTavaninaKes(metin, SAKLAMA_SINIRI, "saklanan ilan metni", log);
}

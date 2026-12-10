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
//    never downloaded and their address is not stored; blank forms and regulations
//    are only listed; requirements and tables are read first;
// 3. download in order with the polite pause and per-ad caps, read with belgeOku
//    (scans go to Claude, at most enCokGorsel per ad);
// 4. aciklamaKur puts the sections in priority order inside the model's window
//    (lib/kariyer-prompts.ts ilanMetni sends the first 24,000 characters) and drops
//    near-duplicates (the same announcement as page text, DOCX and PDF).
//
// Measured for the design (10.12.2026, research run over the six sources):
// attachments are 40 KB-2 MB text PDFs or DOCX, 0 of ~60 scanned outside Kamu İlan /
// İŞKUR Kamu, 1-6 per ad; position tables run 171 to 121,000 characters.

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
  /** Most characters this block may take */
  tavan: number;
  /** When the model window is short, lower-priority blocks shrink down to this */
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

/** Order in the ad text and default size of each class (characters) */
export const EK_ONCELIGI: Record<EkSinifi, number> = { ilan: 20, sart: 30, tablo: 40, kilavuz: 60, diger: 70, form: 90, mevzuat: 90, kisisel: 99 };
export const EK_TAVANI: Record<EkSinifi, number> = { ilan: 24_000, sart: 10_000, tablo: 8_000, kilavuz: 4_000, diger: 3_000, form: 0, mevzuat: 0, kisisel: 0 };
const OKUNMAYAN = new Set<EkSinifi>(["kisisel", "form", "mevzuat"]);
/** Classes worth a Claude transcription when scanned */
const GORSEL_DEGER = new Set<EkSinifi>(["ilan", "sart", "tablo"]);

/** What the model reads of an ad (lib/kariyer-prompts.ts ilanMetni, prompt v2) */
export const MODEL_GORUNUR = 24_000;
/** What is stored (kariyer_ilanlar.aciklama) */
export const SAKLAMA_SINIRI = 30_000;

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
    "(kesin|nihai|isim|atama|davet|cagri) listesi?",
    "puan sirasina gore",
    "kura (cekimi|sonucu)",
    "yerlesen",
    "tercih yerleri",
  ].join("|")
);

/** A title or file name of a results/candidate list (folded match) */
export function kisiselListeMi(metin: string): boolean {
  return KISISEL_DESENI.test(sadeAd(metin));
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
  if (KISISEL_DESENI.test(s) || /sonuc/.test(s)) return "kisisel";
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

/**
 * Link -> URL, or null when it is not a file worth fetching. Cleans what the
 * sources write: entities, NBSP, "http://https://…", spaces and Turkish letters
 * in paths (new URL encodes them), mailto and page links.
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
  if (!uzantisizKabul && !/\.(pdf|docx?|rtf|xlsx?|odt)$/i.test(url.pathname)) return null;
  return url;
}

export interface EkOkumaAyari {
  etiket: string;
  log: (m: string) => void;
  /** Download; default getir with a 60 s timeout */
  indir?: (url: string) => Promise<ArrayBuffer>;
  /** Base for relative links */
  taban?: string;
  /** Accept links without a file extension (a source that knows its links are files) */
  uzantisizKabul?: boolean;
  /** Downloads per ad (default 6) */
  enCokDosya?: number;
  /** Claude transcriptions per ad (default 2) */
  enCokGorsel?: number;
  /** Stop starting downloads after this long (default 180 s) */
  sureMs?: number;
  /** Per-class overrides */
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
  const enCokDosya = ayar.enCokDosya ?? 6;
  let gorselKalan = ayar.enCokGorsel ?? 2;
  const sureMs = ayar.sureMs ?? 180_000;
  const indir = ayar.indir ?? (async (u: string) => (await getir(u, {}, 60_000)).arrayBuffer());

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
        // Otherwise the context may only promote a file to a read class: a sentence
        // before the link often cites "… Esaslar" or a form
        const b = ekSinifi(a.baglam);
        if (b === "sart" || b === "tablo" || b === "ilan" || b === "kilavuz") sinif = b;
      }
    }
    ogeler.push({ url, ad: gorunen || "Ek", sinif, rol: a.rol ?? "ek", sira: ogeler.length });
  }

  // 2. Reading order: the announcement itself, requirements, tables, guides, rest
  // (a source's priority override counts, so the caps hit the least useful files)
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
    // A scan this ad may not send to Claude (its class, or the per-ad limit) stays unread on
    // every run: that is the limit, not a failed read worth another try (worker/yenidenoku.ts)
    const sinirli = !gorselIzinli && (sonuc.durum === "taranmis" || sonuc.durum === "buyuk");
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
  const sinirda = kayit.filter((k) => k.durum === "sinir").length;
  if (sinirda) ayar.log(`${ayar.etiket}: ${sinirda} ek sınır nedeniyle okunmadı`);
  return { bolumler, kayit: kayit.slice(0, 20), ozetSatiri: ekOzeti(kayit), eksikVar };
}

/** "Ekler: Ek-1 Kadro tablosu (okundu); Sağlık Beyan Formu (form, okunmadı); 2 sonuç/aday listesi okunmadı" */
export function ekOzeti(kayit: EkKaydi[]): string {
  if (!kayit.length) return "";
  const parcalar = kayit
    .filter((k) => k.sinif !== "kisisel")
    .map((k) => {
      const durum =
        k.durum === "okundu" || k.durum === "gorselOkundu"
          ? "okundu"
          : k.durum === "atlandi"
            ? `${SINIF_ADI[k.sinif]}, okunmadı`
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

/** Cuts at a line end near n and says how much was left out */
export function kes(metin: string, n: number): string {
  if (metin.length <= n) return metin;
  let i = metin.lastIndexOf("\n", n);
  if (i < n * 0.7) i = n;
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
  // "≥ 90 % the same" can still hide the one line that matters (a sibling copy that
  // differs only in "Önlisans, KPSS P93 en az 60"): the dropped copy's own lines stay
  const var_ = new Set(kapsayan.metin.split("\n").map(satirAnahtari));
  const farkli = kopya.metin.split("\n").filter((l) => {
    const a = satirAnahtari(l);
    return a.length >= 20 && !var_.has(a);
  });
  if (farkli.length) {
    const ek = kes(farkli.join("\n"), 3_000);
    kapsayan.metin += `\n[Aynı metnin öbür kopyasında farklı satırlar${kopya.baslik ? ` (${kopya.baslik.replace(/^#+\s*/, "")})` : ""}:]\n${ek}`;
  }
}

/** A line for comparison: without list markers ("a)", "1."), folded, punctuation as spaces */
function satirAnahtari(satir: string): string {
  return katla(satir.replace(/^\s*(?:[a-zçğıöşü]|\d{1,3})[).-]\s+/i, ""))
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const yaz = (b: Bolum, n: number) => (b.baslik ? `${b.baslik}\n${kes(b.metin, n)}` : kes(b.metin, n));

/**
 * Joins an ad's sections in priority order so the decisive parts sit inside the
 * model's window (MODEL_GORUNUR) and the stored text stays within SAKLAMA_SINIRI.
 * A section ≥ 90 % contained in another is dropped; the container takes the
 * higher priority (ilan.gov.tr: the files[] DOCX holds the whole page text plus
 * the position tables). Then lower-priority sections shrink toward their enAz
 * until the visible budget fits; never silently, each cut says how much it left out.
 */
export function aciklamaKur(bolumler: Bolum[], sonSatir = ""): string {
  const adaylar = bolumler
    .filter((b) => b.metin.trim())
    .map((b) => ({ ...b, imza: imza(b.metin) }));
  const kalan: typeof adaylar = [];
  // Sections too short to judge (a two-line page, a 170-character table) and those the
  // source keeps apart (ayriTut) are neither dropped nor absorb another section
  const karsilastirilir = (b: (typeof adaylar)[number]) => !b.ayriTut && b.imza.size >= 20;
  for (const b of adaylar) {
    if (!karsilastirilir(b)) {
      kalan.push(b);
      continue;
    }
    const kapsayan = kalan.find((k) => karsilastirilir(k) && icerme(b.imza, k.imza) >= 0.9);
    if (kapsayan) {
      devral(kapsayan, b);
      continue;
    }
    for (let i = kalan.length - 1; i >= 0; i--) {
      const k = kalan[i];
      if (karsilastirilir(k) && b.metin.length > k.metin.length && icerme(k.imza, b.imza) >= 0.9) {
        devral(b, k);
        kalan.splice(i, 1);
      }
    }
    kalan.push(b);
  }
  const sirali = kalan.map((b, i) => ({ b, i })).sort((x, y) => x.b.oncelik - y.b.oncelik || x.i - y.i).map((x) => x.b);
  const boy = sirali.map((b) => Math.min(b.metin.length, b.tavan));
  // Heading, blank line and a possible "[… N karakter kısaltıldı]" line count too
  const ek = sirali.map((b) => (b.baslik?.length ?? 0) + 40);
  const toplamBoy = () => boy.reduce((t, n, i) => t + n + ek[i], sonSatir.length + 2);
  // Shrink from the lowest priority up (the first section too, down to its enAz) until
  // the visible window holds everything; a section without enAz keeps its size
  for (let i = sirali.length - 1; i >= 0 && toplamBoy() > MODEL_GORUNUR; i--) {
    const enAz = Math.min(boy[i], sirali[i].enAz ?? boy[i]);
    boy[i] = Math.max(enAz, boy[i] - (toplamBoy() - MODEL_GORUNUR));
  }
  const metin = [...sirali.map((b, i) => yaz(b, boy[i])), sonSatir].filter(Boolean).join("\n\n");
  return kes(metin, SAKLAMA_SINIRI);
}

// İŞKUR "Kamu Memur Alım İlanları" collector — www.iskur.gov.tr.
//
// A different section from the open job listings iskur.ts scrapes on
// esube.iskur.gov.tr: here İŞKUR republishes hiring announcements that public
// institutions send it, each as a PDF. It is a second, independent feed next to
// Kamu İlan (measured 12.11.2026: 35 announcements in 19 provinces; of 19
// sampled, 18 were on Kamu İlan too and one was not).
//
// The section's landing page lists no announcements, only a map with a counter
// per province (<g id="ankara" data-iladi="Ankara" data-count="12">). The rows
// are server-rendered on ?idId=<slug>&il=<name>, one request per province:
//   <tr class="clickable-row" data-file-url="/medya/<key>/<name>.pdf" data-has-file="True">
//     <td><span>16.11.2026 23:55 …</span></td><td>title</td><td><a href=pdf></td>
// Only provinces with a counter above zero are requested, paced with nazikBekle.
//
// The site sits behind a WAF that answers some clients with a 244-byte
// "Request Rejected" page and HTTP 200. That is reported as an error instead of
// an empty scan; nothing here tries to get past it. Measured 12.11.2026: getir's
// request was rejected on both tries, while a bare curl with the same
// User-Agent got the page; which header makes the difference was not probed.
// Re-run 12.11.2026 after review: still rejected on the first request, so the
// adapter has never completed a live scan. Province-page parsing, the PDF
// download and the stored URL are therefore unverified against the live site,
// and the source should stay unregistered until the owner decides what to do.
//
// Attachments (measured 10.12.2026, 34 live rows): every row has one PDF and no
// embedded files; .docx/.rtf and spreadsheet rows are read too in case they appear. Links inside
// the PDFs (portals, regulations, forms) are not followed.
//
// The same reader serves a second section, "Kurum Dışı Kamu İşçi Alım İlanları"
// (/ilanlar/kurumdisi-kamu-isci-alim-ilanlari/, source "iskurkurumdisi"): hirings of
// employers outside the public-worker regulation (municipal companies, SYDV
// foundations and the like) that İŞKUR publishes for announcement only; the
// application goes straight to the employer and the ads are not on e-Şube or Kamu
// İlan. Same map, province pages and /medya/ files (measured 13.12.2026: 59 ads in 23
// provinces). Owner decision 13.12.2026: municipal companies are included. These ads
// are local, so the province is stored as the city and only the profile's provinces
// are requested (the city filter would drop the others anyway).

import { createHash } from "node:crypto";
import type { HamIlan, Kaynak } from "../../lib/kariyer";
import { ISKUR_KURUM_DISI_NOTU, konumdakiIller, sadelestir } from "../../lib/kariyer";
import { belgeOku, belgeTuru } from "./belge";
import { EK_TAVANI, aciklamaKur, type EkKaydi } from "./ekler";
import type { Page } from "playwright-core";
import { metneCevir, nazikBekle, varliklariCoz } from "./http";
import { tarayiciAc } from "./iskur";
import { sonucDuyurusuMu } from "./kamuilan";

const KOK = "https://www.iskur.gov.tr";

/** One announcement section of www.iskur.gov.tr read by this collector */
export interface IskurBolumu {
  /** Landing page of the section (the province map) */
  sayfa: string;
  kaynak: Kaynak;
  /** Prefix of the log lines */
  etiket: string;
  /**
   * Local hirings: the province is the work location (stored as sehir) and only the
   * profile's provinces are requested. Off for the central institutions, which are all
   * filed under Ankara although they hire nationwide.
   */
  yerel: boolean;
  /** First line of every stored description */
  not?: string;
}

export const ISKUR_KAMU_BOLUMU: IskurBolumu = {
  sayfa: `${KOK}/ilanlar/kamu-memur-alim-ilanlari/`,
  kaynak: "iskurkamu",
  etiket: "İŞKUR Kamu",
  yerel: false,
};

export const ISKUR_KURUM_DISI_BOLUMU: IskurBolumu = {
  sayfa: `${KOK}/ilanlar/kurumdisi-kamu-isci-alim-ilanlari/`,
  kaynak: "iskurkurumdisi",
  etiket: "İŞKUR Kurum Dışı",
  yerel: true,
  not: ISKUR_KURUM_DISI_NOTU,
};

/** Province pages requested per run: every province (19 had announcements on 12.11.2026) */
const EN_COK_IL = 81;
/**
 * Pause before one more try when the site drops the connection (ERR_CONNECTION_RESET).
 * On 15.12.2026 it reset nine province pages in a row; the page was left on the browser's
 * error page, so every file request made from it failed too ("Failed to fetch") and the
 * ads closing that day were not read. One pause and one retry, never a loop.
 */
const AG_MOLASI_MS = 45_000;
/** Such pauses per run for file downloads */
const EN_COK_AG_MOLASI = 2;
const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Institution names end in one of these words; the title carries institution
 * and position in a single string ("Kültür ve Turizm Bakanlığı Sözleşmeli
 * Kütüphaneci Alım İlanı 16.11.2026"), so the institution is everything up to
 * the last such word.
 */
const KURUM_SONU =
  /^.*(?:Bakanlığı|Başkanlığı|Komutanlığı|Müdürlüğü|Rektörlüğü|Üniversitesi|Belediyesi|Valiliği|Kaymakamlığı|Kurumu|Kurulu|Ajansı|Vakfı|A\.Ş\.)(?=\s|$)/;

/** File-name words that say nothing about the position (compared after sadelestir) */
const DOSYA_DOLGUSU = new Set(
  ("ilan ilani ilanlari form formu formlari kurum kurumdisi disi kamu alim alimi hk ek ustyazi yazi doc pdf scan tarama metni metin " +
    "talep talebi iskur kep iletisi istihdam ocak subat mart nisan mayis haziran temmuz agustos eylul ekim kasim aralik " +
    "duyuru duyurusu belge belgesi dosya dosyasi document tarihli sayili yeni son imzali resmi kurumu turkiye taranmis adsiz " +
    "image img whatsapp camscanner microsoft word untitled").split(" ")
);
const kelimeler = (s: string) => sadelestir(s).split(" ").filter(Boolean);
/** "Açık İş Sayısı" in any casing a scan transcript may give it */
const ACIK_IS = /\s*a[çÇ][ıIiİ]k\s+[İiIı][şŞ]\s+say[ıIiİ]s[ıIiİ].*$/i;

/** Positions named on the form's "Meslek Adı:" lines, in order, without ISCO codes */
function formMeslekleri(metin: string): string[] {
  const meslekler: string[] = [];
  // The value is on the label's own line, in the same table cell or the next one ("Meslek Adı: | Mimar |");
  // an empty field must not take the line below it
  for (const m of metin.matchAll(/Meslek\s+Ad[ıiIİ]\s*:[ \t]*(?:\|[ \t]*)?([^\n|]{2,120})/gi)) {
    const ad = m[1]
      .replace(ACIK_IS, "")
      .replace(/\[[^\]]*\]?/g, " ")
      // The transcriber's own remark on a handwritten field
      .replace(/\([^)]*(?:yazılmış|okun|belirsiz)[^)]*\)?/gi, " ")
      .replace(/\(?\b\d{4}[.,]\s?\d{2}\b\)?\s*-?/g, " ")
      .replace(/[*_`"]+/g, "")
      // "1 adet Büro işçisi /Daimi": the count and the contract kind are not the position
      .replace(/^\s*\d+\s*(?:adet|ki[şs]i)?\s+/i, "")
      .replace(/\s*\/\s*(?:daimi|ge[çc]ici|s[üu]rekli)\s*$/i, "")
      .replace(/\s+/g, " ")
      .replace(/[\s,;:.\-–(]+$/, "")
      .trim();
    // A line the scan garbled (stray digits) or an empty form field is not a position
    if (ad.length < 3 || ad.length > 70 || /\d/.test(ad) || !/\p{L}{3}/u.test(ad)) continue;
    if (!meslekler.some((x) => sadelestir(x) === sadelestir(ad))) meslekler.push(ad);
  }
  return meslekler;
}

/** The position a file name states ("kuetuephaneci.pdf", "buero-personeli.pdf"); null when it only repeats the institution or says nothing */
function dosyadanPozisyon(baslik: string, dosya: string): string | null {
  let ad = dosya.split("/").pop() ?? "";
  try {
    ad = decodeURIComponent(ad);
  } catch {
    // a stray "%" in the name: taken as it is
  }
  // Umbraco writes ü and ö as "ue" and "oe" (ç, ğ, ş stay; ı may come out as i)
  const parcalar = ad
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/ue/g, "ü")
    .replace(/oe/g, "ö")
    .split(/[-_\s.]+/)
    .map((p) => p.replace(/\d+/g, ""))
    .filter((p) => p.length >= 3);
  const kamuAdi = parcalar.some((p) => sadelestir(p) === "kamu");
  const kurum = kelimeler(baslik);
  // "belediye" for the title's "Belediyesi" repeats the institution; "personeli" for its
  // "Personel" does not ("buero-personeli.pdf" of "… Belediyesi Personel A.Ş.")
  const kurumda = (k: string) => kurum.some((b) => b === k || (k.length >= 4 && b.startsWith(k)));
  const kalan = parcalar.filter((p) => {
    const k = sadelestir(p);
    // Three-letter pieces are abbreviations ("bueyuek-mek-bak"), not a position
    return k.length >= 4 && !DOSYA_DOLGUSU.has(k) && !(kamuAdi && k === "isci") && !kurumda(k);
  });
  if (!kalan.length || kalan.join("").length < 5) return null;
  return kalan.map((p) => p[0].toLocaleUpperCase("tr") + p.slice(1)).join(" ");
}

/**
 * Title and institution of a Kurum Dışı ad. The list row carries only the institution:
 * six different ads were all "DÜZCE BELKA İNSAN KAYNAKLARI A.Ş." on 15.12.2026
 * (kütüphaneci, büro personeli, mimar, …), told apart by nothing on the card and scored
 * from the same words. The position is on the form's "Meslek Adı:" lines; when the file
 * could not be read, often in its name. It goes in FRONT ("Kütüphaneci — DÜZCE BELKA …"):
 * the card shows one truncated line and the institution again under it, so a position
 * after a long company name would be cut off. Left out when the title names it already; a
 * title of digits only gives way to the form's "Kurum Adı/Unvanı".
 */
export function kurumDisiBasligi(hamBaslik: string, metin: string, dosya: string | null): { baslik: string; kurum: string | null; eklendi: boolean } {
  let kurum = hamBaslik;
  if (!/\p{L}/u.test(kurum)) {
    const formdaki = metin.match(/Kurum\s+Ad[ıiIİ]\s*(?:\/\s*[UÜuü]n[vw]an[ıiIİ])?\s*:[ \t]*(?:\|[ \t]*)?([^\n|]{3,120})/i)?.[1];
    kurum = formdaki?.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim() || hamBaslik;
  }
  const baslikta = new Set(kelimeler(kurum));
  // Named already when each of its words is in the title, or differs from a title word only
  // in spelling ("MAKİNELERİ" for "MAKİNALARI"). A position that merely shares words with the
  // company name ("İnsan Kaynakları Uzmanı" of "… İNSAN KAYNAKLARI A.Ş.") is still added
  const yazimFarki = (k: string) => k.length >= 6 && [...baslikta].some((b) => b.length >= 6 && b.slice(0, 5) === k.slice(0, 5));
  const basliktaVar = (m: string) => kelimeler(m).filter((x) => x.length >= 3).every((x) => baslikta.has(x) || yazimFarki(x));
  const formdakiler = formMeslekleri(metin);
  const yeni = formdakiler.filter((m) => !basliktaVar(m));
  let pozisyon: string | null = null;
  if (yeni.length) pozisyon = yeni.length <= 3 ? yeni.join(", ") : `${yeni.slice(0, 2).join(", ")} ve ${yeni.length - 2} meslek daha`;
  // The file name speaks only when the form named no position (unread, or read without a
  // "Meslek Adı" line: the title then stays what it was before the read), the title names
  // none itself, and the title is a name at all (not "2026/3")
  else if (!formdakiler.length && dosya && /\p{L}/u.test(kurum) && !/\(|\s[-–]\s*\p{L}/u.test(kurum)) pozisyon = dosyadanPozisyon(kurum, dosya);
  if (!pozisyon) return { baslik: kurum, kurum: kurum === hamBaslik ? null : kurum, eklendi: false };
  // The row's own title may end in its deadline or a stray dash ("… Ltd.Şti.-15.12.2026", "… A.Ş. -")
  kurum = kurum.replace(/[\s\-–]*\d{2}\.\d{2}\.\d{4}$/, "").replace(/[\s\-–]+$/, "") || kurum;
  return { baslik: `${pozisyon} — ${kurum}`, kurum, eklendi: true };
}

/** What a scan returns; uyari goes on the scan record (worker/ana.ts KaynakSonucu) */
export interface IskurKamuSonucu {
  ilanlar: HamIlan[];
  gorulen: number;
  /** Province pages that failed while others were read ("2/19 il düştü: …") */
  uyari?: string;
  /** The row's deadline for known ads: a later one extends the stored date (worker/takip.ts) */
  sonGunler: { kaynakId: string; sonBasvuru: string }[];
  /** The firewall refused a page or file request and the rest was left to a later scan: that scan is not hurried */
  reddedildi?: boolean;
  /** Open rows this scan really read; gorulen is the map's total when no province of the profile has an ad */
  satir: number;
}

export interface IskurKamuSecenekleri {
  /** Section to read; the "Kamu Memur Alım İlanları" section when left out */
  bolum?: IskurBolumu;
  /** Profile cities; only used by a local section (empty = every province) */
  sehirler?: string[];
  bilinenKimlikler?: Set<string>;
  /** Stored ads read again because their file could not be read (worker/yenidenoku.ts) */
  tekrar?: ReadonlySet<string>;
  /** PDFs downloaded per run; the rest wait for the next run */
  detaySiniri?: number;
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (mesaj: string) => void;
}

interface Il {
  kimlik: string;
  ad: string;
  sayi: number;
}

interface Satir {
  il: string;
  /** Every province page that listed the announcement (the first is il) */
  iller: string[];
  baslik: string;
  /** Site-relative path of the announcement file, when the row has one */
  dosya: string | null;
  bit: Date | null;
  sayfaAdresi: string;
}

// Same wording as kamuilan.ts: without a note the scorer cannot tell "nothing
// was published" from "the text could not be read".
const TARANMIS_PDF_NOTU = "[İlanın PDF'i taranmış görüntü; metni okunamadı. Koşullar ilanın aslından doğrulanmalı.]";
// "dosyası", not "PDF'i": the file may be a Word document or, since 15.12.2026, an image
const INDIRILEMEDI_NOTU = "[İlanın dosyası indirilemedi; yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]";
const DOSYA_YOK_NOTU = "[İlanın dosyası yok; yalnız başlık biliniyor.]";
const okunamadiNotu = (neden: string) => `[İlanın dosyası okunamadı (${neden}); yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]`;
/**
 * A file over the EN_BUYUK_BAYT safety ceiling. Worded so that it does not match
 * worker/yenidenoku.ts OKUNAMADI_NOTU (the ceiling is deterministic, a daily retry would
 * bring the same ~133 MB base64 string over for nothing) but does match lib/kariyer.ts
 * EKSIK_NOTU ("okunmadı"), so the ad still counts as partial.
 */
const TAVAN_NOTU = "[İlanın dosyası güvenlik tavanının (100 MB) üstünde, okunmadı; yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]";
/**
 * File types read here, spreadsheets included; the real type is still told from the bytes.
 * Images too since 15.12.2026: some municipal companies publish the announcement as a
 * scanned .jpg/.png (Falez, Çubuk Belediyesi), which belgeOku reads like a scanned PDF.
 */
const OKUNAN_DOSYA = /\.(pdf|docx?|rtf|xlsx?|odt|ods|jpe?g|png)$/i;
/**
 * Larger files are not brought over: a memory guard (the file crosses from the page as
 * base64), not a content rule. The reader takes the text layer of big PDFs itself.
 */
const EN_BUYUK_BAYT = 100 * 1024 * 1024;

const reddedildiMi = (html: string) => html.length < 2000 && /Request Rejected/i.test(html);

/** The WAF's block page comes with HTTP 200, so getir does not catch it */
function reddiDenetle(html: string) {
  if (reddedildiMi(html)) {
    throw new Error("istek reddedildi (iskur.gov.tr güvenlik duvarı 'Request Rejected' döndü)");
  }
}

/**
 * Downloads one announcement file of any type. The outcomes are kept apart because
 * they are handled differently: a WAF rejection is retried on the next run, the
 * other failures are not expected to heal by themselves.
 */
export async function dosyaIndir(
  sayfa: Page,
  adres: string
): Promise<{ durum: "tamam"; bayt: Uint8Array } | { durum: "reddedildi" | "dosyaDegil" | "buyuk"; bayt?: undefined }> {
  // Fetched by the page itself (same origin, the browser's own request), then handed
  // over as base64. Up to EN_BUYUK_BAYT comes over; belgeOku reads a big PDF's text
  // layer and sends a scan to Claude.
  const cevap = await sayfa.evaluate(
    async ({ url, sinir }) => {
      const r = await fetch(url);
      const bayt = new Uint8Array(await r.arrayBuffer());
      if (bayt.length > sinir) return { buyuk: true, b64: "" };
      let ikili = "";
      for (let i = 0; i < bayt.length; i += 0x8000) ikili += String.fromCharCode(...bayt.subarray(i, i + 0x8000));
      return { buyuk: false, b64: btoa(ikili) };
    },
    { url: adres, sinir: EN_BUYUK_BAYT }
  );
  if (cevap.buyuk) return { durum: "buyuk" };
  // A copy, not a view on Buffer's shared pool: unpdf detaches the buffer it reads
  const bayt = new Uint8Array(Buffer.from(cevap.b64, "base64"));
  // The type comes from the bytes: the WAF's block page (HTTP 200, text/html) or a
  // moved file's HTML page would otherwise pass for the announcement
  if (belgeTuru(bayt) === "html") {
    const html = Buffer.from(bayt.subarray(0, 3000)).toString("utf8");
    return { durum: reddedildiMi(html) ? "reddedildi" : "dosyaDegil" };
  }
  return { durum: "tamam", bayt };
}

/** Opens a page in the browser and returns its HTML */
async function htmlAl(sayfa: Page, adres: string): Promise<string> {
  await sayfa.goto(adres, { waitUntil: "domcontentloaded", timeout: 45_000 });
  return sayfa.content();
}

/** Provinces whose map counter is above zero */
export function illeriAyikla(html: string): Il[] {
  const iller: Il[] = [];
  for (const m of html.matchAll(/<g\s+id="([^"]+)"[^>]*?data-iladi="([^"]*)"[^>]*?data-count="(\d*)"/g)) {
    const sayi = Number(m[3] || 0);
    if (sayi > 0) iller.push({ kimlik: m[1], ad: varliklariCoz(m[2]), sayi });
  }
  return iller;
}

/** "16.11.2026 23:55" in Turkey time (UTC+3, no DST) -> Date */
function sonTarih(metin: string): Date | null {
  const m = metin.match(/(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2}))?/);
  if (!m) return null;
  const saat = m[4] ? Number(m[4]) : 23;
  const dakika = m[5] ? Number(m[5]) : 59;
  return new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), saat - 3, dakika));
}

/** Table rows of one province page */
export function satirlariAyikla(html: string, il: string, sayfaAdresi: string): Satir[] {
  const satirlar: Satir[] = [];
  for (const m of html.matchAll(/<tr class="clickable-row"([^>]*)>([\s\S]*?)<\/tr>/g)) {
    const hucreler = [...m[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((h) => h[1]);
    if (hucreler.length < 2) continue;
    const baslik = metneCevir(hucreler[1]).replace(/\s+/g, " ").trim();
    if (!baslik) continue;
    const yol = varliklariCoz(m[1].match(/data-file-url="([^"]*)"/)?.[1] ?? "").trim();
    satirlar.push({ il, iller: [il], baslik, dosya: yol || null, bit: sonTarih(metneCevir(hucreler[0])), sayfaAdresi });
  }
  return satirlar;
}

/**
 * Umbraco stores every upload under /medya/<key>/; the key identifies the
 * announcement and, unlike the title, is the same on every province page that
 * lists it. Rows without a file fall back to a hash of title + deadline.
 */
export function iskurKamuKimligi(s: Pick<Satir, "dosya" | "baslik" | "bit">): string {
  const anahtar = s.dosya?.match(/^\/medya\/([^/]+)\//)?.[1];
  if (anahtar) return anahtar;
  const ham = `${sadelestir(s.baslik)}|${s.bit?.toISOString().slice(0, 10) ?? ""}`;
  return createHash("sha1").update(ham).digest("hex").slice(0, 20);
}

export async function iskurKamuTara(secenekler: IskurKamuSecenekleri): Promise<IskurKamuSonucu> {
  const { bolum = ISKUR_KAMU_BOLUMU, sehirler = [], bilinenKimlikler = new Set<string>(), detaySiniri = 15 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});

  // A real browser, like worker/kaynaklar/iskur.ts on the same site: the firewall
  // answers the plain Node HTTP client with "Request Rejected" (measured 12.11.2026).
  const tarayici = await tarayiciAc();
  try {
    const sayfa = await (await tarayici.newContext({ locale: "tr-TR" })).newPage();
    return await tara(sayfa, { bolum, sehirler, bilinenKimlikler, tekrar: secenekler.tekrar ?? new Set(), detaySiniri, bugun, log });
  } finally {
    await tarayici.close().catch(() => {});
  }
}

/** The "Kurum Dışı Kamu İşçi Alım İlanları" section; see the header */
export function iskurKurumDisiTara(secenekler: Omit<IskurKamuSecenekleri, "bolum">): Promise<IskurKamuSonucu> {
  return iskurKamuTara({ ...secenekler, bolum: ISKUR_KURUM_DISI_BOLUMU });
}

async function tara(
  sayfa: Page,
  {
    bolum,
    sehirler,
    bilinenKimlikler,
    tekrar,
    detaySiniri,
    bugun,
    log,
  }: { bolum: IskurBolumu; sehirler: string[]; bilinenKimlikler: Set<string>; tekrar: ReadonlySet<string>; detaySiniri: number; bugun: Date; log: (m: string) => void }
): Promise<IskurKamuSonucu> {
  const SAYFA = bolum.sayfa;
  const ETIKET = bolum.etiket;
  const anaHtml = await htmlAl(sayfa, SAYFA);
  reddiDenetle(anaHtml);
  // The map is always rendered, so no province markup at all means the page changed;
  // every counter at zero is a legitimate empty state
  if (!/data-iladi="/.test(anaHtml)) throw new Error("il haritası bulunamadı (sayfa yapısı değişmiş olabilir)");
  let iller = illeriAyikla(anaHtml);
  // Ads on the whole map: when the profile's provinces have none, this is what the scan saw
  // (0 there is a normal state, not the "page structure changed" alert of worker/ana.ts)
  const haritadaki = iller.reduce((t, il) => t + il.sayi, 0);
  // A local section: the provinces outside the profile would only be dropped by the city
  // filter after their files were downloaded. A profile with no province name (only
  // districts, or none at all) keeps every province.
  const istenen = new Set(bolum.yerel ? sehirler.flatMap(konumdakiIller) : []);
  if (istenen.size) {
    const tumu = iller.length;
    iller = iller.filter((il) => konumdakiIller(il.ad).some((k) => istenen.has(k)));
    log(`${ETIKET}: ${tumu} ilde ilan var, profil illerinden ${iller.length} il taranıyor`);
  }
  if (iller.length > EN_COK_IL) log(`${ETIKET}: ${iller.length} ilde ilan var, ilk ${EN_COK_IL} il taranıyor`);

  // The same announcement can be listed under more than one province
  const satirlar = new Map<string, Satir>();
  let ilHatasi = 0;
  /** "Ankara (reason)" per failed province page, for the scan record */
  const dusenIller: string[] = [];
  /** The firewall said no to a page or a file in this scan */
  let reddedildi = false;
  const taranan = iller.slice(0, EN_COK_IL);
  const ilOku = async (il: Il) => {
    const adres = `${SAYFA}?idId=${encodeURIComponent(il.kimlik)}&il=${encodeURIComponent(il.ad)}`;
    await nazikBekle();
    const html = await htmlAl(sayfa, adres);
    reddiDenetle(html);
    const bulunan = satirlariAyikla(html, il.ad, adres);
    if (!bulunan.length) log(`${ETIKET}: ${il.ad} sayacı ${il.sayi} ama tabloda satır yok`);
    for (const s of bulunan) {
      const kimlik = iskurKamuKimligi(s);
      const onceki = satirlar.get(kimlik);
      if (!onceki) satirlar.set(kimlik, s);
      else if (!onceki.iller.includes(il.ad)) onceki.iller.push(il.ad);
    }
  };
  const ilkTurdaDusen: { il: Il; hata: Error }[] = [];
  for (const il of taranan) {
    try {
      await ilOku(il);
    } catch (e) {
      ilkTurdaDusen.push({ il, hata: e as Error });
      log(`${ETIKET}: ${il.ad} sayfası okunamadı: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  // One more try after a pause for the pages a dropped connection cost; a firewall refusal
  // ("Request Rejected") is not knocked on again
  const yenidenDenenecek = ilkTurdaDusen.filter((d) => !/reddedildi/.test(d.hata.message));
  if (yenidenDenenecek.length) {
    log(`${ETIKET}: ${yenidenDenenecek.length} il sayfası okunamadı; ${AG_MOLASI_MS / 1000} sn sonra bir kez daha denenecek`);
    await bekle(AG_MOLASI_MS);
  }
  for (const d of ilkTurdaDusen) {
    let hata = d.hata;
    if (yenidenDenenecek.includes(d)) {
      try {
        await ilOku(d.il);
        continue;
      } catch (e) {
        hata = e as Error;
      }
    }
    ilHatasi++;
    if (/reddedildi/.test(hata.message)) reddedildi = true;
    dusenIller.push(`${d.il.ad} (${hata.message.split("\n")[0].slice(0, 120)})`);
    if (hata !== d.hata) log(`${ETIKET}: ${d.il.ad} sayfası yine okunamadı: ${hata.message.split("\n")[0]}`);
  }
  // Files are requested from inside the page: after a failed navigation it sits on the
  // browser's error page and every request from there fails
  if (!sayfa.url().startsWith(KOK)) {
    await htmlAl(sayfa, SAYFA).catch((e) => log(`${ETIKET}: liste sayfası yeniden açılamadı: ${(e as Error).message.split("\n")[0]}`));
  }
  // Counters said there are announcements but not one row was read: a broken
  // source must not look like a successful empty scan
  if (iller.length && !satirlar.size) {
    throw new Error(`ilan tablosu okunamadı (${iller.length} ilde sayaç var, ${ilHatasi} il sayfası hata verdi)`);
  }

  const suresiGecmemis = [...satirlar].filter(([, s]) => !s.bit || s.bit.getTime() >= bugun.getTime());
  const aktif = suresiGecmemis.filter(([, s]) => !sonucDuyurusuMu(s.baslik));
  // New ads first: a retried file the firewall refuses must not cost the run a new one.
  // Within each, nearest deadline first: the run's file limit used to fill in province order,
  // so an ad closing today (Düzce, 15.12.2026) waited behind ones with a week to go
  const sonGuneGore = (a: [string, Satir], b: [string, Satir]) => (a[1].bit?.getTime() ?? Infinity) - (b[1].bit?.getTime() ?? Infinity);
  const sirali = [...aktif.filter(([k]) => !tekrar.has(k)).sort(sonGuneGore), ...aktif.filter(([k]) => tekrar.has(k)).sort(sonGuneGore)];
  if (aktif.length < suresiGecmemis.length) {
    log(`${ETIKET}: ${suresiGecmemis.length - aktif.length} sonuç/aday listesi duyurusu atlandı (dosyası indirilmedi)`);
  }

  const sonGunler = aktif.flatMap(([k, s]) => (bilinenKimlikler.has(k) && s.bit ? [{ kaynakId: k, sonBasvuru: s.bit.toISOString() }] : []));

  const ilanlar: HamIlan[] = [];
  let pdfHatasi = 0;
  let reddedilen = 0;
  let taranmisSayisi = 0;
  let agMolasi = 0;
  for (const [kimlik, s] of sirali) {
    if (bilinenKimlikler.has(kimlik)) continue;
    if (ilanlar.length >= detaySiniri) break;

    // new URL percent-encodes the Turkish letters Umbraco keeps in file names
    const dosyaAdresi = s.dosya ? new URL(s.dosya, KOK).href : null;
    const kisaBaslik = s.baslik.slice(0, 60);
    let metin = "";
    let not = DOSYA_YOK_NOTU;
    let kayit: EkKaydi | undefined;
    if (dosyaAdresi && !OKUNAN_DOSYA.test(s.dosya ?? "")) {
      not = okunamadiNotu(`${s.dosya?.match(/\.[a-z0-9]+$/i)?.[0] ?? "uzantısız"} dosya okunmuyor`);
      kayit = { ad: "İlan dosyası", url: dosyaAdresi, sinif: "ilan", durum: "atlandi", neden: "desteklenmeyen uzantı" };
    } else if (dosyaAdresi) {
      kayit = { ad: "İlan dosyası", url: dosyaAdresi, sinif: "ilan", durum: "indirilemedi" };
      try {
        await nazikBekle();
        const indirilen = await dosyaIndir(sayfa, dosyaAdresi).catch(async (e) => {
          // A dropped connection: one pause, the list page opened again (the request needs
          // the site's own page), one more try. The second failure is the file's
          if (agMolasi >= EN_COK_AG_MOLASI) throw e;
          agMolasi++;
          log(`${ETIKET}: dosya isteği düştü (${kisaBaslik}); ${AG_MOLASI_MS / 1000} sn sonra bir kez daha denenecek`);
          await bekle(AG_MOLASI_MS);
          await htmlAl(sayfa, SAYFA).catch(() => {});
          return dosyaIndir(sayfa, dosyaAdresi);
        });
        if (indirilen.durum === "reddedildi") {
          // Emitting the announcement now would put its id among the known ones
          // and the file would never be fetched again; leave it (and the rest,
          // rather than keep knocking on a WAF that said no) to the next run.
          // A refused retry ends the retries only; the scan itself succeeded.
          if (tekrar.has(kimlik)) log(`${ETIKET}: yeniden denenen dosya reddedildi (${kisaBaslik})`);
          else reddedilen++;
          reddedildi = true;
          break;
        }
        if (indirilen.durum === "dosyaDegil") {
          pdfHatasi++;
          not = INDIRILEMEDI_NOTU;
          // With a reason on the record: a page served instead of the file (moved, removed)
          // is not a dropped connection, so it waits for the daily retry, not the hourly
          // one (worker/yenidenoku.ts indirmeDustu)
          kayit = { ...kayit, neden: "dosya yerine sayfa geldi" };
          log(`${ETIKET}: dosya yerine başka içerik geldi (${kisaBaslik})`);
        } else if (indirilen.durum === "buyuk") {
          // Over the memory guard: said so, not passed off as a scan
          pdfHatasi++;
          not = TAVAN_NOTU;
          log(`GUVENLIK_TAVANI ${ETIKET}: ${kisaBaslik} dosyası ${EN_BUYUK_BAYT} bayt tavanını aştı, okunmadı`);
          kayit = { ...kayit, durum: "buyuk", neden: "100 MB üstü" };
        } else if (indirilen.durum === "tamam") {
          // A scan (no text, or only a header line) is read from its page images by
          // Claude inside belgeOku; a partly read scan comes back as "taranmis" with what
          // was read and a visible "okunamadı" marker, and the record brings a retry
          const sonuc = await belgeOku(indirilen.bayt, { rol: "ana", etiket: `${ETIKET} (${s.baslik.slice(0, 50)})`, log, gorselIzinli: true, resimIzinli: true });
          metin = sonuc.metin;
          kayit = { ...kayit, tur: sonuc.tur, durum: sonuc.durum, karakter: metin.length, ...(sonuc.neden ? { neden: sonuc.neden } : {}) };
          const taranmis = sonuc.durum === "taranmis" || sonuc.durum === "buyuk";
          if (taranmis) taranmisSayisi++;
          if (!metin) {
            log(`${ETIKET}: ilan dosyası okunamadı (${kisaBaslik}): ${sonuc.neden ?? sonuc.durum}`);
            if (taranmis && sonuc.tur !== "resim") {
              not = TARANMIS_PDF_NOTU;
            } else {
              not = okunamadiNotu(sonuc.neden ?? sonuc.durum);
            }
          }
        }
      } catch (e) {
        pdfHatasi++;
        not = INDIRILEMEDI_NOTU;
        log(`${ETIKET}: dosya okunamadı (${kisaBaslik}): ${(e as Error).message}`);
      }
    }

    // The title repeats the deadline at its end; sonBasvuru already carries it
    const hamBaslik = s.baslik.replace(/\s+\d{2}\.\d{2}\.\d{4}$/, "").trim() || s.baslik;
    // Kurum Dışı rows name only the institution: the position comes from the form or the file name
    const kurumDisi = bolum.kaynak === "iskurkurumdisi" ? kurumDisiBasligi(hamBaslik, metin, s.dosya) : null;
    const baslik = kurumDisi?.baslik ?? hamBaslik;
    const sonEk = hamBaslik.match(KURUM_SONU)?.[0].trim();
    // With a position added, the row's own title is the institution
    const kurum = sonEk && sonEk.length < hamBaslik.length ? sonEk : kurumDisi?.eklendi ? (kurumDisi.kurum ?? hamBaslik) : sonEk;
    const govde = aciklamaKur([{ metin: metin || not, oncelik: 20, tavan: EK_TAVANI.ilan }]);
    ilanlar.push({
      kaynak: bolum.kaynak,
      kaynakId: kimlik,
      baslik,
      sirket: kurum && kurum.length < baslik.length ? kurum : undefined,
      // Central institutions are all filed under Ankara although they hire
      // nationwide, so the province is not a reliable work location; left empty
      // ("unknown") like Kamu İlan and kept in ham. A local section's provinces are
      // the work location ("Ankara / İstanbul" when listed under both).
      sehir: bolum.yerel ? s.iller.join(" / ") : undefined,
      // The announcement file is kept whole (was 24k, then 60k); the class cap is the
      // technical safety ceiling, past which a cut says "[… N karakter kısaltıldı]"
      aciklama: bolum.not ? `${bolum.not}\n\n${govde}` : govde,
      url: dosyaAdresi ?? s.sayfaAdresi,
      sonBasvuru: s.bit?.toISOString(),
      ham: {
        il: s.il,
        ...(s.iller.length > 1 ? { iller: s.iller } : {}),
        baslik: s.baslik,
        dosya: s.dosya,
        pdf: Boolean(metin),
        taranmis: kayit?.durum === "taranmis",
        ekler: kayit ? [kayit] : [],
        ekSurumu: 4,
      },
    });
  }
  if (reddedilen) {
    // Nothing new got through: a blocked source must not look like a successful scan
    if (!ilanlar.length) throw new Error("ilan PDF'i reddedildi (iskur.gov.tr güvenlik duvarı 'Request Rejected' döndü)");
    log(`${ETIKET}: bir PDF isteği reddedildi, kalan ilanlar sonraki taramaya bırakıldı`);
  }
  if (taranmisSayisi) log(`${ETIKET}: ${taranmisSayisi} ilanın PDF'i taranmış görüntü, metni okunamadı`);
  if (pdfHatasi) log(`${ETIKET}: ${pdfHatasi} ilanın PDF'i okunamadı, yalnız başlıkla değerlendirilecek`);
  // Some province pages failed while others were read: not silent any more. A scan with a
  // warning is tried again within 2 hours instead of 6 (worker/ana.ts yakinZamandaTarandiMi).
  const uyari = dusenIller.length ? `${dusenIller.length}/${taranan.length} il düştü: ${dusenIller.join(", ")}` : undefined;
  const gorulen = iller.length ? aktif.length : haritadaki;
  return { ilanlar, gorulen, satir: aktif.length, sonGunler, ...(uyari ? { uyari } : {}), ...(reddedildi ? { reddedildi } : {}) };
}

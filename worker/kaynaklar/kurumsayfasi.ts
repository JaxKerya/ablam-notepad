// Announcement page on an institution's own site.
//
// Kariyer Kapısı lists some calls only as a link (ilanTipi 2, "başvuru kurum sitesinde"):
// the platform holds no text, so before 13.12.2026 such an ad was scored from its title
// (MSB uzman erbaş: 55 "özet" for a men-only intake). This module opens that link once,
// takes the page's readable text and the documents it links to, and hands both back to the
// collector, which reads the documents with ekleriOku like its own attachments (same
// ceilings, same personal-list rule, same scan costs).
//
// Rules:
// - only official public-sector hosts (RESMI_ALAN); a redirect is followed only while it
//   stays on such a host, at most YONLENDIRME_SINIRI times, and never back to an address
//   already asked (a self-redirect that sets a cookie is an access check: not passed);
// - no challenge, CAPTCHA or bot check is answered: a page that serves one is "not read";
// - one GET per page with the shared browser-like headers (http.ts getir); the documents
//   are downloaded under the same redirect rule (resmiIndir);
// - a page counts as the announcement only when it is about this ad: never the site's home
//   page, and most of the title's own words (not the institution's name, not filler) must
//   be on it, and it must not link to two or more other notices (duyuruListesiMi). A home
//   page or a list of notices holds other calls' texts and files.
//
// Measured 13.12.2026 on personeltemin.msb.gov.tr/AnaSayfa/DuyuruDetay/?id=…: the page is
// server-rendered (the call text is in the HTML); the guide is a download link without a
// file extension (/Genel/HVLDokuman/DosyaIndir?pDosyaNo=…, "indirmek için tıklayınız.",
// its name in the text before the link). A plain curl got a "challenge" page (HTTP 404,
// <div id="challenge">, meta refresh) after a cookie-setting self-redirect; Node's fetch
// got the page directly. Where the check is served, the page stays unread.
//
// A page whose HTML is only a script shell (TCDD's Vue site, 14.12.2026: "doesn't work
// properly without JavaScript", the notice comes from its own /api/v1/notice-content) is
// opened once in the headless browser the İŞKUR collector uses (tarayiciylaCiz) and the
// rendered page goes through the same checks. Only after a plain 200 shell: never after an
// access check, a redirect loop or a challenge; the browser keeps its own identity, goes
// only to official hosts, and loads no images, fonts or trackers.

import { metinYetersizMi, metniToparla } from "./belge";
import type { Bolum, EkAdayi } from "./ekler";
import { getirYonlendirmeden, gomuluBelgeAdresleri, metneCevir, varliklariCoz } from "./http";
import { ILAN_MODEL_SINIRI } from "../../lib/kariyer-prompts";
import { sadelestir } from "../../lib/kariyer";
import { tarayiciAc } from "./iskur";

/**
 * Official public hosts: *.gov.tr plus universities, municipalities, schools, the armed
 * forces, the police and the military (and those second-level names themselves)
 */
export const RESMI_ALAN = /(?:^|\.)(?:gov|edu|bel|k12|tsk|pol|mil)\.tr$/;
/** Document and spreadsheet files; position tables often come as xls/xlsx/ods */
export const EK_UZANTISI = /\.(pdf|docx?|rtf|xlsx?|odt|ods)$/i;
/**
 * A download handler on the page's own host ("/Genel/HVLDokuman/DosyaIndir?pDosyaNo=…",
 * "Download.aspx?id=…"): a file without an extension. Narrow on purpose: a page link taken
 * for a file is read as HTML and would mark the ad as partly unread.
 */
const INDIRME_YOLU = /indir|download|getfile|dosyagetir|filehandler/i;
/** Link texts that say nothing about the file ("indirmek için tıklayınız.", a bare address) */
const ANLAMSIZ_BAGLANTI = /^(https?:|www\.)|t[ıi]kla|^(indir|ek|dosya|link|ba[gğ]lant[ıi]|buraya)\.?$/i;

const YONLENDIRME_SINIRI = 4;
/** Below this many letters the page holds no announcement text (a shell filled by script, a refusal) */
const EN_AZ_HARF = 150;
/**
 * A page without documents needs this many letters and announcement words (belge.ts
 * metinYetersizMi) to stand for the announcement: an application landing page ("Sınav
 * Başvuru" and a login box, 444 characters on turkiye.gov.tr) is not one
 */
const ILAN_EN_AZ_HARF = 400;
/** Login wall (e-Devlet, a site account): the announcement is not behind it, nothing is entered */
const GIRIS_SAYFASI = /type\s*=\s*["']?password|kimli[gğ]inizi do[gğ]rulamad[ıi]n[ıi]z|giri[sş] yapm[ıi][sş] olman[ıi]z gerekmektedir/i;
/** An access check served instead of the page; never answered */
const DENETIM_SAYFASI = /id=["'](?:challenge|cf-challenge|challenge-form)["']|g-recaptcha|h-captcha|cf-browser-verification/i;

/**
 * A site's home page ("/", "/index.php", "/anasayfa", "/tr", and up to three such parts:
 * "/tr/anasayfa", "/Home/Index", "/anasayfa.aspx", "/index.php/tr"): never one call's
 * announcement. Not with a query: "/?p=123" and "/index.php?option=com_content&id=5" are
 * pages of their own.
 */
const ANA_SAYFA_PARCASI = String.raw`(?:(?:index|default|anasayfa|ana-sayfa|home)(?:\.(?:php|html?|aspx?|jsp))?|tr|en)`;
const ANA_SAYFA_YOLU = new RegExp(String.raw`^\/?(?:${ANA_SAYFA_PARCASI}(?:\/${ANA_SAYFA_PARCASI}){0,2})?\/?$`, "i");

export function anaSayfaMi(url: URL): boolean {
  return url.search.length <= 1 && ANA_SAYFA_YOLU.test(url.pathname);
}

/**
 * Title words that do not tell one call from another: filler, contract and post-type words
 * every notice of a site carries, and the words that dress an institution's name. Folded.
 */
const GENEL_KELIME = new Set([
  "ilan", "ilani", "ilanlari", "duyuru", "duyurusu", "duyurulari", "hakkinda", "iliskin", "alim", "alimi", "alimina",
  "alimlari", "personel", "personeli", "temin", "temini", "yili", "yil", "donem", "donemi", "adet", "kisi", "kisilik",
  "kadro", "kadrosu", "kadrolari", "sozlesmeli", "surekli", "gecici", "isci", "memur", "memuru", "basvuru", "basvurulari",
  "sinav", "sinavi", "giris", "ile", "icin", "olarak", "uzere", "calistirilmak", "uzerinde", "ve", "veya", "bir",
  "baskanligi", "baskanlik", "bakanligi", "belediyesi", "belediye", "rektorlugu", "universitesi", "mudurlugu", "genel",
  "komutanligi", "sekreterligi", "kurumu", "kurulu", "teskilati", "teskilatinda", "merkez", "tasra", "il", "ilce",
  "turkiye", "cumhuriyeti",
]);

/**
 * Military and security post names (folded; lib/kariyer.ts GOREV_ROLLERI). One institution
 * opens several such calls on one day with near-identical pages (MSB uzman erbaş and
 * sözleşmeli er), so a post the title names must be on the page itself: half of the other
 * words is not enough ("Kara Kuvvetleri" is on both). "Sözleşmeli er" is matched only with
 * its own suffixes ("er" alone is a prefix of many words); the others as a word start.
 */
const GOREV_IFADELERI: [RegExp, RegExp][] = [
  [/(?:^| )sozlesmeli er(?= |$)/, /(?:^| )sozlesmeli er(?:ler|leri|lerin|e|i|in)?(?= |$)/],
  ...["uzman erbas", "uzman jandarma", "astsubay", "subay", "bekci", "polis", "korucu", "muhafaza memur"].map(
    (g): [RegExp, RegExp] => [new RegExp(`(?:^| )${g}`), new RegExp(`(?:^| )${g}`)]
  ),
];

const katla = (metin: string) => sadelestir(metin.replace(/[âÂ]/g, "a").replace(/[îÎ]/g, "i").replace(/[ûÛ]/g, "u"));

/** The title's own words (folded): without the institution's name, filler and numbers */
function baslikKelimeleri(baslik: string, kurum?: string): string[] {
  const kurumda = new Set(sadelestir(kurum ?? "").split(" "));
  const kelimeler = katla(baslik)
    .split(" ")
    .filter((k) => k.length >= 3 && !/\d/.test(k) && !GENEL_KELIME.has(k) && !kurumda.has(k));
  return [...new Set(kelimeler)];
}

/**
 * True when the page is about the ad: every military or security post the title names is on
 * it (GOREV_IFADELERI), and at least half of the title's own words are (by stem, Turkish
 * suffixes vary: "erbaş" / "erbaşı"). A title with no word of its own ("X Belediyesi Personel
 * Alım İlanı") cannot be checked by words and passes; the home-page rule still applies to it.
 */
export function baslikSayfadaMi(baslik: string, kurum: string | undefined, sayfaMetni: string): boolean {
  const sayfa = ` ${katla(sayfaMetni)}`;
  const sadeBaslik = katla(baslik);
  if (GOREV_IFADELERI.some(([b, s]) => b.test(sadeBaslik) && !s.test(sayfa))) return false;
  const kelimeler = baslikKelimeleri(baslik, kurum);
  if (!kelimeler.length) return true;
  const bulunan = kelimeler.filter((k) => sayfa.includes(` ${k.length > 5 ? k.slice(0, Math.max(5, k.length - 2)) : k}`));
  return bulunan.length * 2 >= kelimeler.length;
}

/** The address as a URL when it is http(s) on an official public host, else null */
/** Folded link text that names a notice of its own ("… Alım İlanı", "… Temini", "… Duyurusu") */
const DUYURU_BAGLANTISI = /(?:^| )(?:ilani|ilanlari|duyurusu|temini|alimi)(?: |$)/;
/** Words of a document's name, not of a call ("Alım İlanı Metni", "Ek-1 Kadro Listesi") */
const BELGE_KELIMESI = new Set(["metni", "metin", "eki", "ekleri", "listesi", "tablosu", "formu", "kilavuzu", "dilekce", "dilekcesi"]);

/**
 * True when the page lists other notices: at least two links in its announcement part name a
 * notice that is not this ad (a list of notices, or a page with another call's links). Its
 * text and files would be read as this ad's, so the page is not read (the ad keeps its title).
 */
export function duyuruListesiMi(bolge: string, baslik: string, kurum: string | undefined): boolean {
  const baskalari = new Set<string>();
  for (const m of bolge.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const yazi = metneCevir(m[1]).replace(/\s+/g, " ").trim();
    const sade = katla(yazi);
    if (!DUYURU_BAGLANTISI.test(sade)) continue;
    if (!baslikKelimeleri(yazi, kurum).some((k) => !BELGE_KELIMESI.has(k))) continue;
    if (baslikSayfadaMi(baslik, kurum, yazi)) continue;
    baskalari.add(sade);
  }
  return baskalari.size >= 2;
}

export function resmiAdres(adres: string, taban?: string): URL | null {
  let url: URL;
  try {
    url = new URL(varliklariCoz(adres).trim(), taban);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return RESMI_ALAN.test(url.hostname.toLowerCase()) ? url : null;
}

export interface KurumSayfasiSonucu {
  durum: "okundu" | "okunamadi";
  /** Why the page was not read (for the ad note and the log) */
  neden?: string;
  /** Address answered after redirects */
  adres?: string;
  /** Characters of page text kept */
  karakter: number;
  /** The page text as an ad section (empty when not read) */
  bolumler: Bolum[];
  /** Documents the page links to or embeds, for the collector's ekleriOku */
  ekler: EkAdayi[];
}

/** Charset from the header, then from the page's meta tag; UTF-8 by default */
function cozumle(veri: ArrayBuffer, turBasligi: string): string {
  const ilk = new TextDecoder("latin1").decode(veri.slice(0, 4096));
  const ad =
    /charset=["']?([\w-]+)/i.exec(turBasligi)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(ilk)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(ad.toLowerCase()).decode(veri);
  } catch {
    return new TextDecoder("utf-8").decode(veri);
  }
}

const harfSayisi = (html: string) => (metneCevir(html).match(/\p{L}/gu) ?? []).length;

/** Longest <tag>…</tag> block by text (several <article>s: the announcement is the long one) */
function enUzunBlok(html: string, etiket: string): string | undefined {
  const desen = new RegExp(`<${etiket}\\b[^>]*>([\\s\\S]*?)<\\/${etiket}>`, "gi");
  let en: string | undefined;
  let enBoy = 0;
  for (const m of html.matchAll(desen)) {
    const boy = harfSayisi(m[1]);
    if (boy > enBoy) [en, enBoy] = [m[1], boy];
  }
  return en;
}

/**
 * Class or id words of a block that holds a menu or a site-wide list, not the announcement
 * ("sidebar", "left-menu", "son-duyurular", "haberler-listesi", "widget"). Checked per word
 * of the attribute, whole word. A bare "duyuru"/"haber" (often the announcement's own
 * wrapper), state words on a page wrapper ("has-sidebar") and any element that also says it
 * is the content ("duyuru-detay", "widget-content") do not count.
 */
const YAN_BLOK =
  /^(?:\w*-?sidebar[\w-]*|side-bar[\w-]*|sidenav[\w-]*|[\w-]*breadcrumb[\w-]*|[\w-]*widget[\w-]*|(?:main|top|left|right|side|mega|sub)?-?menu(?:-?(?:wrapper|container|list|bar|area))?|navbar[\w-]*|(?:son|diger|ilgili|related|latest)-?(?:duyuru|haber|news)[\w-]*|(?:duyurular|haberler|news)(?:-?(?:list|liste|listesi|kutu|box|slider))?|related[\w-]*|slider[\w-]*|carousel[\w-]*|footer[\w-]*)$/i;
const YAN_BLOK_DISI = /^(?:has|with|no|is)-/i;
const ICERIK_BLOGU = /detay|detail|content|icerik|article|makale|entry/i;

function yanBlokMu(acilis: string): boolean {
  let yan = false;
  for (const m of acilis.matchAll(/\s(?:class|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const kelimeler = (m[1] ?? m[2] ?? m[3] ?? "").split(/\s+/).filter(Boolean);
    if (kelimeler.some((k) => ICERIK_BLOGU.test(k))) return false;
    if (kelimeler.some((k) => !YAN_BLOK_DISI.test(k) && YAN_BLOK.test(k))) yan = true;
  }
  return yan;
}

/** Removes <div>/<section>/<ul>/<ol> blocks (with what they nest) whose class or id names a menu or a list */
function yanBloklariSil(html: string): string {
  let sonuc = html;
  const acilisDeseni = /<(div|section|ul|ol)\b[^>]*>/gi;
  for (let m = acilisDeseni.exec(sonuc); m; m = acilisDeseni.exec(sonuc)) {
    if (!yanBlokMu(m[0])) continue;
    const etiket = m[1].toLowerCase();
    const ic = new RegExp(`<(/?)${etiket}\\b[^>]*>`, "gi");
    ic.lastIndex = m.index + m[0].length;
    let derinlik = 1;
    let son = -1;
    for (let t = ic.exec(sonuc); t; t = ic.exec(sonuc)) {
      derinlik += t[1] ? -1 : 1;
      if (!derinlik) {
        son = t.index + t[0].length;
        break;
      }
    }
    // An unclosed block is left alone: removing to the end could take the announcement
    if (son < 0) continue;
    sonuc = `${sonuc.slice(0, m.index)} ${sonuc.slice(son)}`;
    acilisDeseni.lastIndex = m.index;
  }
  return sonuc;
}

/**
 * The part of the page that carries the announcement: <main> or the longest <article>
 * when the page has one with text, otherwise <body> without its navigation, header,
 * footer and side blocks, and without plain blocks whose class or id names a menu or a
 * site-wide list ("Son Duyurular", "Haberler"; their documents belong to other calls).
 * Head, comments, scripts, styles and option lists never count. A removal that would leave
 * no text (a site that wraps everything in <header>) is undone.
 */
export function anaBolge(html: string): string {
  const temiz = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|select)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, " ");
  const govde = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(temiz)?.[1] ?? temiz;
  const kirpilmis = (s: string) => s.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  for (const etiket of ["main", "article"]) {
    const blok = enUzunBlok(govde, etiket);
    if (blok && harfSayisi(blok) >= EN_AZ_HARF) return harfSayisi(kirpilmis(blok)) >= EN_AZ_HARF ? kirpilmis(blok) : blok;
  }
  const kirpik = kirpilmis(govde);
  if (harfSayisi(kirpik) < EN_AZ_HARF) return govde;
  const yansiz = yanBloklariSil(kirpik);
  return harfSayisi(yansiz) >= EN_AZ_HARF ? yansiz : kirpik;
}

function dosyaAdi(url: URL): string {
  const son = url.pathname.split("/").pop() ?? "";
  try {
    return decodeURIComponent(son);
  } catch {
    return son;
  }
}

/** Last words before a link: the name of the file it points to ("… Başvuru Kılavuzu [indirmek için tıklayınız]") */
function oncekiMetin(html: string, konum: number): string {
  const once = metneCevir(html.slice(Math.max(0, konum - 1_500), konum).replace(/^[^<]*>/, ""));
  const satirlar = once.split("\n").map((s) => s.trim()).filter((s) => (s.match(/\p{L}/gu) ?? []).length >= 3);
  return satirlar.at(-1)?.replace(/\s+/g, " ").slice(-120) ?? "";
}

/**
 * Documents linked from the page's announcement part: a file with a document extension on
 * an official host, or a download handler on the page's own host. Named by the link text,
 * or by the words before it when the text says nothing ("tıklayınız").
 */
export function sayfaEkleri(bolge: string, sayfaAdresi: URL): EkAdayi[] {
  const ekler = new Map<string, EkAdayi>();
  for (const m of bolge.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = resmiAdres(m[1] ?? m[2] ?? m[3] ?? "", sayfaAdresi.href);
    if (!url) continue;
    url.hash = "";
    const dosya = EK_UZANTISI.test(url.pathname);
    const indirme = url.hostname === sayfaAdresi.hostname && INDIRME_YOLU.test(url.pathname + url.search);
    if (!dosya && !indirme) continue;
    if (ekler.has(url.href)) continue;
    const yazi = metneCevir(m[4]).replace(/\s+/g, " ").trim();
    const baglam = oncekiMetin(bolge, m.index ?? 0);
    const anlamsiz = (yazi.match(/\p{L}/gu) ?? []).length < 3 || ANLAMSIZ_BAGLANTI.test(yazi);
    ekler.set(url.href, { url: url.href, ad: anlamsiz ? baglam || yazi : yazi, baglam });
  }
  return [...ekler.values()];
}

type Cevap = Awaited<ReturnType<typeof getirYonlendirmeden>>;

/**
 * GET on an official public host, following a redirect only while it stays on such a host
 * (at most YONLENDIRME_SINIRI, never back to an address already asked). Returns the answer
 * and the address that gave it, or the reason it was not fetched. A network error throws.
 */
async function resmiGetir(
  baslangic: URL,
  basliklar: Record<string, string>,
  zamanAsimiMs?: number
): Promise<{ cevap: Cevap; url: URL } | { neden: string; url: URL }> {
  let url = baslangic;
  const sorulan = new Set<string>();
  for (let adim = 0; ; adim++) {
    sorulan.add(url.href);
    const cevap = await getirYonlendirmeden(url.href, { headers: basliklar }, zamanAsimiMs);
    if (cevap.status < 300 || cevap.status >= 400) return { cevap, url };
    const yer = cevap.headers.get("location") ?? "";
    await cevap.body?.cancel();
    const sonraki = resmiAdres(yer, url.href);
    if (!yer) return { neden: `HTTP ${cevap.status} yönlendirmesi adres vermedi`, url };
    if (!sonraki) return { neden: `resmî olmayan bir adrese yönlendirdi (${yer.slice(0, 80)}), izlenmedi`, url };
    // A self-redirect that only sets a cookie is an access check; it is not passed
    if (sorulan.has(sonraki.href)) return { neden: "yönlendirme aynı adrese dönüyor (erişim denetimi), izlenmedi", url };
    if (adim + 1 >= YONLENDIRME_SINIRI) return { neden: `${YONLENDIRME_SINIRI} yönlendirmeden sonra sayfa gelmedi`, url };
    url = sonraki;
  }
}

/** Download time per document, as ekleriOku's own default */
const INDIRME_SURESI_MS = 180_000;

/**
 * Download for ekleriOku of the documents an institution page links to: the same official-
 * host redirect rule as the page (a download handler that answers 302 to a file host or a
 * login page is not followed). Throws with the reason, which ekleriOku records.
 */
export async function resmiIndir(adres: string): Promise<ArrayBuffer> {
  const url = resmiAdres(adres);
  if (!url) throw new Error(`resmî kamu alan adı değil, indirilmedi — ${adres.slice(0, 120)}`);
  const sonuc = await resmiGetir(url, {}, INDIRME_SURESI_MS);
  if ("neden" in sonuc) throw new Error(`${sonuc.neden} — ${adres.slice(0, 120)}`);
  return sonuc.cevap.arrayBuffer();
}

/** The ad the page is opened for: its title and institution, to tell its page from another */
export interface SayfaIlani {
  baslik: string;
  kurum?: string;
}

/**
 * Opens an announcement page on an official public host and returns its text section and
 * the documents it links to. Never throws: a page that cannot be read comes back as
 * "okunamadi" with the reason, and the caller keeps the ad.
 */
export async function kurumSayfasiOku(
  adres: string,
  ayar: { etiket: string; log: (m: string) => void; oncelik?: number; ilan?: SayfaIlani }
): Promise<KurumSayfasiSonucu> {
  const bos = (neden: string, son?: string): KurumSayfasiSonucu => {
    ayar.log(`${ayar.etiket}: kurum sayfası okunamadı (${adres.slice(0, 100)}): ${neden}`);
    return { durum: "okunamadi", neden, adres: son, karakter: 0, bolumler: [], ekler: [] };
  };
  const url = resmiAdres(adres);
  if (!url) return bos("resmî kamu alan adı değil, açılmadı");
  // The link is the document itself: the attachment reader opens it
  if (EK_UZANTISI.test(url.pathname)) {
    return { durum: "okundu", adres: url.href, karakter: 0, bolumler: [], ekler: [{ url: url.href, ad: "İlan metni (kurum sitesi)", sinif: "ilan", rol: "ana" }] };
  }
  if (anaSayfaMi(url)) return bos("bağlantı kurumun ana sayfası, ilana ait sayfa değil; açılmadı");
  let sonuc: Awaited<ReturnType<typeof resmiGetir>>;
  try {
    sonuc = await resmiGetir(url, { accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
  } catch (e) {
    return bos((e as Error).message.slice(0, 160), url.href);
  }
  if ("neden" in sonuc) return bos(sonuc.neden, sonuc.url.href);
  const { cevap, url: son } = sonuc;
  const tur = cevap.headers.get("content-type") ?? "";
  if (!/html|xml|text\/plain/i.test(tur) && tur) {
    // An extensionless link that answers with a file: read as the announcement document
    await cevap.body?.cancel();
    return { durum: "okundu", adres: son.href, karakter: 0, bolumler: [], ekler: [{ url: son.href, ad: "İlan metni (kurum sitesi)", sinif: "ilan", rol: "ana" }] };
  }
  let html: string;
  try {
    html = cozumle(await cevap.arrayBuffer(), tur);
  } catch (e) {
    return bos(`sayfa indirilemedi: ${(e as Error).message.slice(0, 120)}`, son.href);
  }
  const ayiklanan = sayfayiAyikla(html, son, { oncelik: ayar.oncelik, ilan: ayar.ilan });
  // A script shell answered with a plain 200 (sayfayiAyikla reports marked access checks
  // first; a shell carrying a bot-defence script or a challenge's wording is not rendered)
  if (ayiklanan.durum === "okunamadi" && ayiklanan.neden === BETIK_NEDENI) {
    if (cevap.status !== 200) return bos(`HTTP ${cevap.status}, sayfada okunur metin yok`, son.href);
    if (KORUMA_IZI.test(html)) return bos("erişim/bot denetimi sayfası döndü, aşılmadı", son.href);
    const cizim = await tarayiciylaCiz(son);
    if ("neden" in cizim) return bos(`${BETIK_NEDENI}; ${cizim.neden}`, son.href);
    const ikinci = sayfayiAyikla(cizim.html, cizim.url, { oncelik: ayar.oncelik, ilan: ayar.ilan });
    if (ikinci.durum === "okunamadi") return bos(`tarayıcıyla açıldı ama ${ikinci.neden ?? "okunamadı"}`, cizim.url.href);
    ayar.log(`${ayar.etiket}: kurum sayfası betikle yükleniyor, tarayıcıyla okundu (${cizim.url.hostname}, ${ikinci.karakter} karakter, ${ikinci.ekler.length} belge)`);
    return ikinci;
  }
  if (ayiklanan.durum === "okunamadi") return bos(ayiklanan.neden ?? "bilinmiyor", son.href);
  return ayiklanan;
}

const BETIK_NEDENI = "sayfada okunur metin yok (içerik betikle yükleniyor olabilir)";
/** Time for a rendered page's text to arrive and settle */
const CIZIM_SURESI_MS = 25_000;
/** Hard ceiling for one render, launch to close: a page that freezes its renderer is cut off */
const CIZIM_TAVANI_MS = 70_000;
/** Not loaded while rendering: nothing in them is text */
const ATLANAN_KAYNAK = new Set(["image", "media", "font"]);
const IZLEYICI = /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|yandex\.(?:ru|com\.tr)|hotjar\.com|facebook\.(?:net|com))$/i;
/**
 * Bot defences and challenges, in a shell's HTML or among the requests a render makes:
 * F5 TSPD, Cloudflare, Imperva/Incapsula, AWS WAF, DataDome, PerimeterX, DDoS-Guard,
 * Sucuri, reCAPTCHA, hCaptcha, Turnstile. A page that serves one stays unread.
 */
const KORUMA_IZI =
  /\/TSPD\/|bobcmn|_cf_chl_opt|\/cdn-cgi\/challenge-platform|cf-turnstile|challenge-error-text|_Incapsula_Resource|Incapsula incident|awswaf|captcha-delivery|ddos-guard|sucuri|enable JavaScript and cookies|support ID is|grecaptcha|recaptcha\/api|hcaptcha/i;
const KORUMA_HOSTU = /(?:^|\.)(?:challenges\.cloudflare\.com|recaptcha\.net|hcaptcha\.com|captcha-delivery\.com|perimeterx\.net|px-cdn\.net|px-cloud\.net)$/i;
const KORUMA_YOLU = /\/recaptcha\/|\/cdn-cgi\/challenge-platform|\/TSPD\/|_Incapsula_Resource/i;

/**
 * Renders a page in the headless browser and returns its HTML and address, or why it could
 * not. The plain fetch already resolved the address (son), so the browser must get the page
 * in one main-frame request answered 200, with no redirect or reload (a challenge sets a
 * cookie and reloads), never request a bot-defence or CAPTCHA resource, and load nothing
 * from a non-official host as a frame. Waits until the page's own requests are done and its
 * letter count holds (not for the network to go quiet: TCDD's analytics never does).
 */
async function tarayiciylaCiz(url: URL): Promise<{ html: string; url: URL } | { neden: string }> {
  let tarayici: Awaited<ReturnType<typeof tarayiciAc>> | undefined;
  let tavan: ReturnType<typeof setTimeout> | undefined;
  try {
    tarayici = await tarayiciAc();
    const t = tarayici;
    tavan = setTimeout(() => void t.close().catch(() => {}), CIZIM_TAVANI_MS);
    const baglam = await tarayici.newContext({ locale: "tr-TR", acceptDownloads: false, serviceWorkers: "block" });
    const sayfa = await baglam.newPage();
    // A popup is not followed
    baglam.on("page", (p) => {
      if (p !== sayfa) void p.close().catch(() => {});
    });
    let koruma = false;
    const belgeler: import("playwright-core").Request[] = [];
    let bekleyen = 0;
    await baglam.route("**/*", (r) => {
      const istek = r.request();
      let adres: URL;
      try {
        adres = new URL(istek.url());
      } catch {
        return r.abort();
      }
      if (KORUMA_HOSTU.test(adres.hostname) || KORUMA_YOLU.test(adres.pathname)) {
        koruma = true;
        return r.abort();
      }
      if (ATLANAN_KAYNAK.has(istek.resourceType()) || IZLEYICI.test(adres.hostname)) return r.abort();
      // No frame of any kind from a non-official host
      if (istek.isNavigationRequest() && !resmiAdres(istek.url())) return r.abort();
      return r.continue();
    });
    sayfa.on("request", (q) => {
      try {
        if (q.isNavigationRequest() && q.frame() === sayfa.mainFrame()) belgeler.push(q);
      } catch {
        // a request without a frame yet is not the main document
      }
      if (q.resourceType() === "xhr" || q.resourceType() === "fetch") bekleyen++;
    });
    const bitti = (q: import("playwright-core").Request) => {
      if (q.resourceType() === "xhr" || q.resourceType() === "fetch") bekleyen = Math.max(0, bekleyen - 1);
    };
    sayfa.on("requestfinished", bitti);
    sayfa.on("requestfailed", bitti);
    const ilk = await sayfa.goto(url.href, { waitUntil: "commit", timeout: 30_000 });
    if (!ilk || ilk.status() !== 200) return { neden: `tarayıcıda HTTP ${ilk?.status() ?? "yanıt yok"}` };
    const bas = Date.now();
    let onceki = -1;
    while (Date.now() - bas < CIZIM_SURESI_MS && !koruma) {
      await sayfa.waitForTimeout(1000);
      const harf = await sayfa.evaluate(() => (document.body?.innerText.match(/\p{L}/gu) ?? []).length).catch(() => 0);
      if (harf >= EN_AZ_HARF && harf === onceki && bekleyen === 0) break;
      onceki = harf;
    }
    if (koruma) return { neden: "sayfa bot denetimi/CAPTCHA yüklüyor, aşılmadı" };
    if (belgeler.length !== 1 || belgeler[0].redirectedFrom()) {
      return { neden: "sayfa tarayıcıda yönlendirildi ya da yeniden yüklendi (erişim denetimi olabilir), aşılmadı" };
    }
    const son = resmiAdres(sayfa.url());
    if (!son || son.origin + son.pathname !== url.origin + url.pathname) return { neden: "tarayıcıda başka bir adrese gidildi, okunmadı" };
    const html = await sayfa.content();
    if (KORUMA_IZI.test(html)) return { neden: "sayfa bot denetimi/CAPTCHA içeriyor, aşılmadı" };
    return { html, url: son };
  } catch (e) {
    return { neden: `tarayıcıyla açılamadı: ${(e as Error).message.split("\n")[0].slice(0, 120)}` };
  } finally {
    clearTimeout(tavan);
    await tarayici?.close().catch(() => {});
  }
}

/**
 * Text section and documents of a fetched announcement page (url: the address answered).
 * "okunamadi" with the reason when the page is an access check, a login wall, a shell filled
 * by script, too thin to be the announcement, the site's home page (after redirects) or,
 * when the ad is given, a page that is not about it (baslikSayfadaMi).
 */
export function sayfayiAyikla(html: string, url: URL, secenek: { oncelik?: number; ilan?: SayfaIlani } = {}): KurumSayfasiSonucu {
  const oncelik = secenek.oncelik ?? 20;
  const okunamadi = (neden: string): KurumSayfasiSonucu => ({ durum: "okunamadi", neden, adres: url.href, karakter: 0, bolumler: [], ekler: [] });
  const bolge = anaBolge(html);
  if (DENETIM_SAYFASI.test(html) && harfSayisi(bolge) < EN_AZ_HARF * 4) return okunamadi("erişim/bot denetimi sayfası döndü, aşılmadı");
  // A link that ended on the home page (the notice was taken down, or never had a page)
  if (anaSayfaMi(url)) return okunamadi("kurumun ana sayfası açıldı, ilana ait sayfa değil");
  const ekler = sayfaEkleri(bolge, url);
  // Embedded documents (<iframe>/<embed>/<object>) on an official host are attachments too;
  // one elsewhere keeps metneCevir's "not read" line in the text
  let gomuluHepsi = true;
  for (const g of gomuluBelgeAdresleri(bolge, url.href)) {
    const u = resmiAdres(g);
    if (!u) {
      gomuluHepsi = false;
      continue;
    }
    if (!ekler.some((e) => e.url === u.href)) ekler.push({ url: u.href, ad: dosyaAdi(u) || "Sayfaya gömülü belge" });
  }
  const metin = metniToparla(metneCevir(bolge, { gomuluBelgeNotu: !gomuluHepsi }));
  const harf = (metin.match(/\p{L}/gu) ?? []).length;
  if (!ekler.length) {
    if (harf < EN_AZ_HARF) return okunamadi(BETIK_NEDENI);
    if (GIRIS_SAYFASI.test(bolge) && harf < ILAN_EN_AZ_HARF * 4) return okunamadi("sayfa giriş istiyor (e-Devlet/oturum), ilan metni yok");
    if (harf < ILAN_EN_AZ_HARF || metinYetersizMi(metin)) return okunamadi(`sayfada ilan metni yok (${harf} harf)`);
  }
  // Another call's page, a list of notices: its text and files would be read as this ad's
  if (secenek.ilan) {
    if (duyuruListesiMi(bolge, secenek.ilan.baslik, secenek.ilan.kurum)) {
      return okunamadi("sayfa başka duyuruları listeliyor (duyuru listesi), ilana ait sayfa değil");
    }
    const sayfaBasligi = metneCevir(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
    const ekAdlari = ekler.map((e) => e.ad).join("\n");
    if (!baslikSayfadaMi(secenek.ilan.baslik, secenek.ilan.kurum, `${sayfaBasligi}\n${metin}\n${ekAdlari}`)) {
      return okunamadi("sayfa bu ilana ait görünmüyor (başlığın kelimelerinin çoğu sayfada yok)");
    }
  }
  return {
    durum: "okundu",
    adres: url.href,
    karakter: metin.length,
    bolumler: metin
      ? [{ baslik: `## İlan sayfası (kurum sitesi: ${url.hostname})`, metin, oncelik, tavan: ILAN_MODEL_SINIRI }]
      : [],
    ekler,
  };
}

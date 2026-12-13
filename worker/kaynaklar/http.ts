// Düz HTTP ile çalışan kaynakların ortak parçaları (ilan.gov.tr, LinkedIn,
// Jooble, Careerjet). Tarayıcı gerektiren tek kaynak İŞKUR; o playwright'ta.
//
// fetch Node'un kendisinden değil undici paketinden: ilan.gov.tr sunucusu
// TLS zincirinde ara sertifikayı (GeoTrust TLS RSA CA G1) göndermiyor.
// Tarayıcılar ve Windows curl'ü ara sertifikayı kendileri indiriyor, Node ve
// Ubuntu OpenSSL indirmiyor -> "unable to verify the first certificate".
// Çözüm: DigiCert'in herkese açık ara sertifikası depoda, güvenilen kök
// listesine ekleniyor. Sertifika 2027-11'de doluyor; o zaman yenilenmeli.

import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

const ARA_SERTIFIKA = readFileSync(new URL("../sertifikalar/geotrust-tls-rsa-ca-g1.pem", import.meta.url), "utf8");
// Same problem on webdosya.csb.gov.tr (Yerel Yönetimler attachments): the server
// omits "SSL2BUY EMEA RSA Organization Validation Secure Server CA". Taken from the
// certificate's own AIA URL (crt.sectigo.com); chains to Sectigo Public Server
// Authentication Root R46, which Node already trusts. Expires 2034-07-30.
const SSL2BUY_ARA = readFileSync(new URL("../sertifikalar/ssl2buy-emea-rsa-ov.pem", import.meta.url), "utf8");
// And on www.pa.edu.tr (Polis Akademisi, POMEM watcher): "Sectigo Public Server
// Authentication CA DV R36" is omitted. From the certificate's own AIA URL
// (crt.sectigo.com), signed by Root R46 (checked 13.12.2026). Expires 2036-03-21.
const SECTIGO_DV_ARA = readFileSync(new URL("../sertifikalar/sectigo-dv-r36.pem", import.meta.url), "utf8");
const dagitici = new Agent({ connect: { ca: [...rootCertificates, ARA_SERTIFIKA, SSL2BUY_ARA, SECTIGO_DV_ARA] } });

/** Gerçek bir tarayıcı gibi görünen istek başlıkları — bazı siteler boş UA'yı reddediyor */
const TARAYICI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36";

export const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kaynak siteyi yormamak için istekler arası rastgele 1,5–3,5 sn */
export const nazikBekle = () => bekle(1500 + Math.random() * 2000);

/**
 * fetch sarmalayıcısı: zaman aşımı, tarayıcı başlıkları, HTTP hatasında
 * anlaşılır mesaj. Kaynak kırıldığında kariyer_taramalar'a düşen hata bu mesaj.
 * Default timeout 60 s (was 30 s): only the worker imports this file, and a slow
 * government server must not cost an ad its page. A safety ceiling, not a content rule;
 * there is deliberately no response-size limit.
 */
export async function getir(url: string, init: UndiciRequestInit = {}, zamanAsimiMs = 60_000, yonlendirmeDondur = false) {
  const denetim = new AbortController();
  const sayac = setTimeout(() => denetim.abort(), zamanAsimiMs);
  try {
    const cevap = await undiciFetch(url, {
      ...init,
      dispatcher: dagitici,
      signal: denetim.signal,
      headers: {
        "user-agent": TARAYICI_UA,
        "accept-language": "tr-TR,tr;q=0.9,en;q=0.8",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    // yonlendirmeDondur (with redirect: "manual"): a 3xx answer goes back to the caller
    if (!cevap.ok && !(yonlendirmeDondur && cevap.status >= 300 && cevap.status < 400)) {
      throw new Error(`HTTP ${cevap.status} — ${url.slice(0, 120)}`);
    }
    return cevap;
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error(`zaman aşımı (${zamanAsimiMs / 1000} sn) — ${url.slice(0, 120)}`);
    throw e;
  } finally {
    clearTimeout(sayac);
  }
}

/**
 * getir that does not follow redirects: a 3xx answer is returned with its Location header,
 * so the caller decides where it may go (worker/kaynaklar/kurumsayfasi.ts follows only
 * official public-sector hosts). Plain fetch follows a redirect to any host.
 */
export function getirYonlendirmeden(url: string, init: UndiciRequestInit = {}, zamanAsimiMs = 60_000) {
  return getir(url, { ...init, redirect: "manual" }, zamanAsimiMs, true);
}

const VARLIKLAR: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ccedil: "ç", Ccedil: "Ç", ouml: "ö", Ouml: "Ö", uuml: "ü", Uuml: "Ü",
  scedil: "ş", Scedil: "Ş", inodot: "ı", gbreve: "ğ", Gbreve: "Ğ", Idot: "İ",
};

/** &amp; &#231; &#x131; gibi HTML varlıklarını çözer */
export function varliklariCoz(metin: string): string {
  return metin
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, ad) => VARLIKLAR[ad] ?? m);
}

/**
 * Line put where a page embeds a document that is not read with the page. Contains
 * "okunmadı" so lib/kariyer.ts EKSIK_NOTU counts the ad text as incomplete.
 */
export const GOMULU_BELGE_NOTU = "[Sayfada gömülü bir belge (PDF/Word/Excel) var; metni bu sayfayla okunmadı.]";

/** Opening tag of an embedded object */
const GOMULU_ETIKET = /<(?:iframe|embed|object)\b[^>]*>/gi;
/** File types the attachment reader handles, anywhere in the address (also a viewer's ?file=…pdf) */
const BELGE_UZANTISI = /\.(?:pdf|docx?|xlsx?|odt|ods|rtf)(?=$|[?#&/"'])/i;

/**
 * Address of the document an <iframe>/<embed>/<object> tag shows, or undefined for
 * anything else (a video, a map, a page). Viewer links ("viewer.html?file=%2Fdosya.pdf")
 * count; the address is returned as written in the page (entities decoded).
 */
function gomuluBelgeAdresi(etiket: string): string | undefined {
  const deger = etiket.match(/\s(?:src|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const adres = deger ? varliklariCoz(deger[1] ?? deger[2] ?? deger[3] ?? "").trim() : "";
  const cozulmus = adres.replace(/%2e/gi, ".").replace(/%2f/gi, "/");
  if (adres && BELGE_UZANTISI.test(cozulmus)) return adres;
  // <embed type="application/pdf" src="/dosya?id=7">: the type names it
  if (adres && /\stype\s*=\s*["']?application\/pdf/i.test(etiket)) return adres;
  return undefined;
}

/**
 * Addresses of the documents embedded in a page (see metneCevir), resolved against the
 * page address, in page order, without duplicates. For a source that wants to hand them
 * to the attachment reader (worker/kaynaklar/ekler.ts), which applies the personal-list
 * rules before anything is downloaded or stored.
 */
export function gomuluBelgeAdresleri(html: string, sayfaAdresi: string): string[] {
  const adresler: string[] = [];
  for (const m of html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").matchAll(GOMULU_ETIKET)) {
    const adres = gomuluBelgeAdresi(m[0]);
    if (!adres) continue;
    try {
      const gosterici = new URL(adres, sayfaAdresi);
      // A viewer page ("…/viewer.html?file=/dosya.pdf"): the file is its parameter
      const dosya = [...gosterici.searchParams.values()].find((d) => BELGE_UZANTISI.test(d));
      const hedef = dosya ? new URL(dosya, gosterici) : gosterici;
      // "#page=2" or a viewer's "#zoom=…" names the same file
      hedef.hash = "";
      const tam = hedef.href;
      if (!adresler.includes(tam)) adresler.push(tam);
    } catch {
      // Not a usable address
    }
  }
  return adresler;
}

/**
 * HTML -> düz metin. Blok etiketlerini satır sonuna çevirir ki ilan
 * açıklamasındaki liste maddeleri birbirine yapışmasın; modele giden metin bu.
 * Tables keep their shape: one row per line, cells split by " | " (the same separator as
 * belge.ts docxMetni). Cells joined by a bare space made a position table one long run of
 * words in which the model could not tell which requirement belonged to which post.
 * A document embedded in the page (<iframe>, <embed>, <object> pointing at a PDF, Word,
 * Excel, OpenDocument or RTF file) is not fetched here: it is replaced by GOMULU_BELGE_NOTU
 * (no address, so a personal list's address is never kept), which tells the scorer and
 * lib/kariyer.ts EKSIK_NOTU ("okunmadı") that part of the ad is missing. A source that
 * reads those files itself (gomuluBelgeAdresleri, then the attachment reader) passes
 * { gomuluBelgeNotu: false }. Videos and maps are left alone.
 * Known gap: text that exists only as a picture (<img>) is not read; decoration and logos
 * cannot be told apart from it here.
 */
export function metneCevir(html: string, secenek: { gomuluBelgeNotu?: boolean } = {}): string {
  const notlu = secenek.gomuluBelgeNotu ?? true;
  return varliklariCoz(
    html
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(GOMULU_ETIKET, (etiket) => (notlu && gomuluBelgeAdresi(etiket) ? `\n${GOMULU_BELGE_NOTU}\n` : " "))
      .replace(/<br\s*\/?>/gi, "\n")
      // A block inside a cell (<td><p>…</p></td>) must not break the row
      .replace(/<\/(p|div)>(\s*<\/t[dh]>)/gi, "$2")
      .replace(/<\/t[dh]>/gi, " | ")
      .replace(/<\/(p|div|li|tr|h[1-6]|ul|ol|table)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    // The separator after a row's last cell
    .replace(/(?: ?\|)+ ?(?=\n|$)/g, "")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

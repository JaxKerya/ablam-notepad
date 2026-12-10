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
// embedded files; .docx/.rtf rows are read too in case they appear. Links inside
// the PDFs (portals, regulations, forms) are not followed.

import { createHash } from "node:crypto";
import type { HamIlan } from "../../lib/kariyer";
import { sadelestir } from "../../lib/kariyer";
import { belgeOku, belgeTuru } from "./belge";
import { aciklamaKur, type EkKaydi } from "./ekler";
import type { Page } from "playwright-core";
import { metneCevir, nazikBekle, varliklariCoz } from "./http";
import { tarayiciAc } from "./iskur";
import { sonucDuyurusuMu } from "./kamuilan";

const KOK = "https://www.iskur.gov.tr";
const SAYFA = `${KOK}/ilanlar/kamu-memur-alim-ilanlari/`;

/** Province pages requested per run; 19 had announcements on 12.11.2026 */
const EN_COK_IL = 30;

/**
 * Institution names end in one of these words; the title carries institution
 * and position in a single string ("Kültür ve Turizm Bakanlığı Sözleşmeli
 * Kütüphaneci Alım İlanı 16.11.2026"), so the institution is everything up to
 * the last such word.
 */
const KURUM_SONU =
  /^.*(?:Bakanlığı|Başkanlığı|Komutanlığı|Müdürlüğü|Rektörlüğü|Üniversitesi|Belediyesi|Valiliği|Kaymakamlığı|Kurumu|Kurulu|Ajansı|A\.Ş\.)(?=\s|$)/;

export interface IskurKamuSecenekleri {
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
  baslik: string;
  /** Site-relative path of the announcement file, when the row has one */
  dosya: string | null;
  bit: Date | null;
  sayfaAdresi: string;
}

// Same wording as kamuilan.ts: without a note the scorer cannot tell "nothing
// was published" from "the text could not be read".
const TARANMIS_PDF_NOTU = "[İlanın PDF'i taranmış görüntü; metni okunamadı. Koşullar ilanın aslından doğrulanmalı.]";
const INDIRILEMEDI_NOTU = "[İlanın PDF'i indirilemedi; yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]";
const DOSYA_YOK_NOTU = "[İlanın dosyası yok; yalnız başlık biliniyor.]";
const okunamadiNotu = (neden: string) => `[İlanın dosyası okunamadı (${neden}); yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]`;
/** File types read here; the real type is still told from the bytes */
const OKUNAN_DOSYA = /\.(pdf|docx?|rtf)$/i;
/** Same as belge.ts GORSEL_EN_BUYUK_BAYT: larger files are not brought over */
const EN_BUYUK_BAYT = 20_000_000;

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
  // over as base64. Up to 20 MB comes over: the text path skips PDFs over 8 MB, and
  // such a file is almost always a scan, which Claude reads from its page images.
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
    satirlar.push({ il, baslik, dosya: yol || null, bit: sonTarih(metneCevir(hucreler[0])), sayfaAdresi });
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

export async function iskurKamuTara(secenekler: IskurKamuSecenekleri): Promise<{ ilanlar: HamIlan[]; gorulen: number }> {
  const { bilinenKimlikler = new Set<string>(), detaySiniri = 15 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});

  // A real browser, like worker/kaynaklar/iskur.ts on the same site: the firewall
  // answers the plain Node HTTP client with "Request Rejected" (measured 12.11.2026).
  const tarayici = await tarayiciAc();
  try {
    const sayfa = await (await tarayici.newContext({ locale: "tr-TR" })).newPage();
    return await tara(sayfa, { bilinenKimlikler, tekrar: secenekler.tekrar ?? new Set(), detaySiniri, bugun, log });
  } finally {
    await tarayici.close().catch(() => {});
  }
}

async function tara(
  sayfa: Page,
  { bilinenKimlikler, tekrar, detaySiniri, bugun, log }: { bilinenKimlikler: Set<string>; tekrar: ReadonlySet<string>; detaySiniri: number; bugun: Date; log: (m: string) => void }
): Promise<{ ilanlar: HamIlan[]; gorulen: number }> {
  const anaHtml = await htmlAl(sayfa, SAYFA);
  reddiDenetle(anaHtml);
  // The map is always rendered, so no province markup at all means the page changed;
  // every counter at zero is a legitimate empty state
  if (!/data-iladi="/.test(anaHtml)) throw new Error("il haritası bulunamadı (sayfa yapısı değişmiş olabilir)");
  const iller = illeriAyikla(anaHtml);
  if (iller.length > EN_COK_IL) log(`İŞKUR Kamu: ${iller.length} ilde ilan var, ilk ${EN_COK_IL} il taranıyor`);

  // The same announcement can be listed under more than one province
  const satirlar = new Map<string, Satir>();
  let ilHatasi = 0;
  for (const il of iller.slice(0, EN_COK_IL)) {
    const adres = `${SAYFA}?idId=${encodeURIComponent(il.kimlik)}&il=${encodeURIComponent(il.ad)}`;
    try {
      await nazikBekle();
      const html = await htmlAl(sayfa, adres);
      reddiDenetle(html);
      const bulunan = satirlariAyikla(html, il.ad, adres);
      if (!bulunan.length) log(`İŞKUR Kamu: ${il.ad} sayacı ${il.sayi} ama tabloda satır yok`);
      for (const s of bulunan) {
        const kimlik = iskurKamuKimligi(s);
        if (!satirlar.has(kimlik)) satirlar.set(kimlik, s);
      }
    } catch (e) {
      ilHatasi++;
      log(`İŞKUR Kamu: ${il.ad} sayfası okunamadı: ${(e as Error).message}`);
    }
  }
  // Counters said there are announcements but not one row was read: a broken
  // source must not look like a successful empty scan
  if (iller.length && !satirlar.size) {
    throw new Error(`ilan tablosu okunamadı (${iller.length} ilde sayaç var, ${ilHatasi} il sayfası hata verdi)`);
  }

  const suresiGecmemis = [...satirlar].filter(([, s]) => !s.bit || s.bit.getTime() >= bugun.getTime());
  const aktif = suresiGecmemis.filter(([, s]) => !sonucDuyurusuMu(s.baslik));
  // New ads first: a retried file the firewall refuses must not cost the run a new one
  const sirali = [...aktif.filter(([k]) => !tekrar.has(k)), ...aktif.filter(([k]) => tekrar.has(k))];
  if (aktif.length < suresiGecmemis.length) {
    log(`İŞKUR Kamu: ${suresiGecmemis.length - aktif.length} sonuç/aday listesi duyurusu atlandı (dosyası indirilmedi)`);
  }

  const ilanlar: HamIlan[] = [];
  let pdfHatasi = 0;
  let reddedilen = 0;
  let taranmisSayisi = 0;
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
        const indirilen = await dosyaIndir(sayfa, dosyaAdresi);
        if (indirilen.durum === "reddedildi") {
          // Emitting the announcement now would put its id among the known ones
          // and the file would never be fetched again; leave it (and the rest,
          // rather than keep knocking on a WAF that said no) to the next run.
          // A refused retry ends the retries only; the scan itself succeeded.
          if (tekrar.has(kimlik)) log(`İŞKUR Kamu: yeniden denenen dosya reddedildi (${kisaBaslik})`);
          else reddedilen++;
          break;
        }
        if (indirilen.durum === "dosyaDegil") {
          pdfHatasi++;
          not = INDIRILEMEDI_NOTU;
          log(`İŞKUR Kamu: dosya yerine başka içerik geldi (${kisaBaslik})`);
        } else if (indirilen.durum === "buyuk") {
          // Over Claude's PDF limit too; such a file has always been a scan
          taranmisSayisi++;
          not = TARANMIS_PDF_NOTU;
          kayit = { ...kayit, durum: "buyuk", neden: "20 MB üstü" };
        } else if (indirilen.durum === "tamam") {
          // A scan (no text, or only a header line) is read from its page images by
          // Claude inside belgeOku; its fragment is never passed on as the announcement
          const sonuc = await belgeOku(indirilen.bayt, { rol: "ana", etiket: `İŞKUR Kamu (${s.baslik.slice(0, 50)})`, log, gorselIzinli: true });
          metin = sonuc.metin;
          kayit = { ...kayit, tur: sonuc.tur, durum: sonuc.durum, karakter: metin.length, ...(sonuc.neden ? { neden: sonuc.neden } : {}) };
          if (!metin) {
            log(`İŞKUR Kamu: ilan dosyası okunamadı (${kisaBaslik}): ${sonuc.neden ?? sonuc.durum}`);
            if (sonuc.durum === "taranmis" || sonuc.durum === "buyuk") {
              taranmisSayisi++;
              not = TARANMIS_PDF_NOTU;
            } else {
              not = okunamadiNotu(sonuc.neden ?? sonuc.durum);
            }
          }
        }
      } catch (e) {
        pdfHatasi++;
        not = INDIRILEMEDI_NOTU;
        log(`İŞKUR Kamu: dosya okunamadı (${kisaBaslik}): ${(e as Error).message}`);
      }
    }

    // The title repeats the deadline at its end; sonBasvuru already carries it
    const baslik = s.baslik.replace(/\s+\d{2}\.\d{2}\.\d{4}$/, "").trim() || s.baslik;
    const kurum = baslik.match(KURUM_SONU)?.[0].trim();
    ilanlar.push({
      kaynak: "iskurkamu",
      kaynakId: kimlik,
      baslik,
      sirket: kurum && kurum.length < baslik.length ? kurum : undefined,
      // Central institutions are all filed under Ankara although they hire
      // nationwide, so the province is not a reliable work location; left empty
      // ("unknown") like Kamu İlan and kept in ham
      sehir: undefined,
      // A long text is cut with an explicit "[… N karakter kısaltıldı]" note
      aciklama: aciklamaKur([{ metin: metin || not, oncelik: 20, tavan: 24_000 }]),
      url: dosyaAdresi ?? s.sayfaAdresi,
      sonBasvuru: s.bit?.toISOString(),
      ham: {
        il: s.il,
        baslik: s.baslik,
        dosya: s.dosya,
        pdf: Boolean(metin),
        taranmis: !metin && not === TARANMIS_PDF_NOTU,
        ekler: kayit ? [kayit] : [],
        ekSurumu: 2,
      },
    });
  }
  if (reddedilen) {
    // Nothing new got through: a blocked source must not look like a successful scan
    if (!ilanlar.length) throw new Error("ilan PDF'i reddedildi (iskur.gov.tr güvenlik duvarı 'Request Rejected' döndü)");
    log("İŞKUR Kamu: bir PDF isteği reddedildi, kalan ilanlar sonraki taramaya bırakıldı");
  }
  if (taranmisSayisi) log(`İŞKUR Kamu: ${taranmisSayisi} ilanın PDF'i taranmış görüntü, metni okunamadı`);
  if (pdfHatasi) log(`İŞKUR Kamu: ${pdfHatasi} ilanın PDF'i okunamadı, yalnız başlıkla değerlendirilecek`);
  return { ilanlar, gorulen: aktif.length };
}

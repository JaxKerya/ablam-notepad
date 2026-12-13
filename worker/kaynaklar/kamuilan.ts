// Kamu İlan collector — kamuilan.sbb.gov.tr (Presidency of Strategy and Budget).
//
// One page listing every active public-sector hiring announcement. The home
// page server-renders all of them as <a href='ilanDetay.aspx?kod=…'> in two
// markups: the headline slider (black / patrol / h5date spans) and the full
// list (alt_p1 / alt_p2 paragraphs, dates in <em>). The same announcement can
// appear in both, so items are de-duplicated by institution + title.
//
// `kod` is encrypted per session: it opens the announcement only with the
// session cookie of the page that produced it and a Referer from the home
// page, and then returns the announcement PDF itself (measured 10.11.2026; any
// other request gets a 404 page). Because those links expire, the stored URL is
// the home page and the stable id is a hash of institution | title | start date.
//
// Re-measured 12.11.2026 looking for a link that opens the announcement itself:
// there is none. The page has no other per-announcement link (no direct PDF
// path, no id), every page load issues a different `kod` for the same
// announcement, and the request is answered with the PDF only when it carries a
// Referer from this site (the cookie turned out not to matter); without it the
// server returns a 1.2 kB error page. A link opened from our app or an e-mail
// never has that Referer, so a stored `kod` link would be a dead link. The
// institution search box is a POST form, so it cannot be deep-linked either.
// The stored URL therefore stays the home page.
// No robots.txt (404), so nothing is disallowed; requests are paced with
// nazikBekle like every other source.
//
// Attachments (measured 10.12.2026, 21 files): each `kod` returns exactly one PDF
// with the position table inside it and no embedded files. Links inside the PDFs
// go to application portals, regulations, KVKK texts and scoring forms, so they
// are not followed.

import { createHash } from "node:crypto";
import type { HamIlan } from "../../lib/kariyer";
import { sadelestir } from "../../lib/kariyer";
import { belgeOku, katla, type BelgeSonucu } from "./belge";
import { EK_TAVANI, aciklamaKur, kisiselListeMi, type Bolum, type EkKaydi } from "./ekler";
import { getir, metneCevir, nazikBekle } from "./http";

const SITE = "https://kamuilan.sbb.gov.tr/";

// Notices about an earlier announcement, not announcements: "İPTAL İLANI",
// "KADRO İPTAL İLANI", "DÜZELTME İLANI" and the site's own typo "DÜLETME
// İLANI" (8 of the 91 live items on 12.11.2026). Their PDFs are a few hundred
// characters with no position in them, so they were being downloaded and scored
// as if they were job ads. The pattern needs the word İLANI right after, so a
// real ad that merely mentions a correction in a longer title is kept.
const DUYURU_BASLIGI = /(?:^|\s)(?:iptal|düzeltme|dületme)\s+ilan[ıi](?:\s|$)/;

export function duyuruMu(baslik: string): boolean {
  return DUYURU_BASLIGI.test(baslik.toLocaleLowerCase("tr"));
}

// Results and candidate lists name people: such a notice is not an ad and its file
// is never downloaded (none in the list on 10.12.2026; also used by iskurkamu.ts).
// "mülakat"/"sözlü sınav" are left out on purpose: real ads name their exam stages.
const SONUC_BASLIGI = /sonuc|kazanan|asil (ve )?yedek|yedek liste|aday listesi|sinava (girecek|cagrilan|davet)|basari sirasi|isim listesi/;

export function sonucDuyurusuMu(baslik: string): boolean {
  // The shared list (ekler.ts) adds call-ups, reserves and rankings ("Başarı Listesi")
  return SONUC_BASLIGI.test(katla(baslik)) || kisiselListeMi(baslik);
}

// Skipping a notice must not lose what it says about the announcement it refers
// to, which stays in the same list under the same institution name. The title
// never names that announcement, so the link is institution (+ dates):
//  - a whole-announcement "İPTAL İLANI" carrying the same date range as an
//    announcement of the same institution cancels it: that one is dropped
//    (12.11.2026: Asarcık "1 MEMUR ALACAK" 1-3 Aralık, Doğanyol 2-4 Aralık);
//  - every other pairing (a cancellation with different dates such as Eleşkirt,
//    which could also be an older round cancelled before a re-announcement; a
//    "KADRO İPTAL" that removes only some positions; a correction) cannot be
//    decided from the list, so the announcement is kept and the notice's own
//    text is put in front of its description for the scorer to read. For
//    Sarıidris that correction is the only readable text: the ad is a scan.
function tamIptalMi(baslik: string): boolean {
  const b = baslik.toLocaleLowerCase("tr");
  return duyuruMu(baslik) && b.includes("iptal") && !b.includes("kadro");
}

const gunu = (t: Date | null) => t?.toISOString().slice(0, 10) ?? "";

function ayniTarihler(a: ListeOgesi, b: ListeOgesi): boolean {
  return Boolean(a.bas) && gunu(a.bas) === gunu(b.bas) && gunu(a.bit) === gunu(b.bit);
}

/** The notice's whole text: a correction can change the position table or the requirements (was cut at 3k) */
function duyuruNotu(d: ListeOgesi, metin: string): string {
  const govde = metin
    ? `Duyurunun metni: ${metin}`
    : "Duyurunun metni okunamadı; ilanın aslından doğrulanmalı.";
  return `[Dikkat: aynı kurumun listede ayrı bir "${d.baslik}" duyurusu var. Bu ilanı iptal etmiş ya da koşullarını değiştirmiş olabilir. ${govde}]`;
}

// A scanned announcement has no text layer, so pdfMetni returns "" (2 of the 91
// live items on 12.11.2026, both municipal memur ads). Without this note the
// scorer sees an ad with no description and cannot tell "nothing was published"
// from "the text could not be read".
const TARANMIS_PDF_NOTU = "[İlanın PDF'i taranmış görüntü; metni okunamadı. Koşullar ilanın aslından doğrulanmalı.]";
const okunamadiNotu = (neden: string) => `[İlanın dosyası okunamadı (${neden}); yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]`;

export interface KamuIlanSecenekleri {
  bilinenKimlikler: Set<string>;
  /** PDFs downloaded per run; the rest wait for the next run */
  detaySiniri?: number;
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (mesaj: string) => void;
}

interface ListeOgesi {
  kod: string;
  kurum: string;
  baslik: string;
  bas: Date | null;
  bit: Date | null;
}

const AYLAR = ["ocak", "şubat", "mart", "nisan", "mayıs", "haziran", "temmuz", "ağustos", "eylül", "ekim", "kasım", "aralık"];

/**
 * "11 Kasım - 25 Kasım" -> dates. The page omits the year: the start is put in
 * the year that makes it closest to today, and an end month earlier than the
 * start month rolls over to the next year (e.g. "25 Aralık - 8 Ocak").
 */
export function tarihAraligi(metin: string, bugun: Date): { bas: Date | null; bit: Date | null } {
  const parcalar = [...metin.toLocaleLowerCase("tr").matchAll(/(\d{1,2})\s+([a-zçğıöşü]+)/g)]
    .map((m) => ({ gun: Number(m[1]), ay: AYLAR.indexOf(m[2]) }))
    .filter((p) => p.ay >= 0);
  if (!parcalar.length) return { bas: null, bit: null };
  const yil = bugun.getFullYear();
  const enYakin = (gun: number, ay: number) =>
    [yil - 1, yil, yil + 1]
      .map((y) => new Date(Date.UTC(y, ay, gun)))
      .sort((a, b) => Math.abs(a.getTime() - bugun.getTime()) - Math.abs(b.getTime() - bugun.getTime()))[0];
  const bas = enYakin(parcalar[0].gun, parcalar[0].ay);
  let bit: Date | null = null;
  if (parcalar[1]) {
    const y = parcalar[1].ay < parcalar[0].ay ? bas.getUTCFullYear() + 1 : bas.getUTCFullYear();
    bit = new Date(Date.UTC(y, parcalar[1].ay, parcalar[1].gun, 23, 59));
  }
  return { bas, bit };
}

/** Parses both markups of the home page */
export function listeyiAyikla(html: string, bugun: Date): ListeOgesi[] {
  const sinif = (blok: string, ad: string) => {
    const m = blok.match(new RegExp(`class\\s*=\\s*'${ad}'[^>]*>([\\s\\S]*?)<\\/(?:span|p|em)>`));
    return m ? metneCevir(m[1]).replace(/\s+/g, " ").trim() : "";
  };
  const ogeler: ListeOgesi[] = [];
  const gorulen = new Set<string>();
  for (const m of html.matchAll(/<a href='ilanDetay\.aspx\?kod=([^']+)'[^>]*>([\s\S]*?)<\/a>/g)) {
    const blok = m[2];
    const kurum = sinif(blok, "black") || sinif(blok, "alt_p1");
    // In the list markup the dates sit in an <em> inside alt_p2
    const ham2 = blok.match(/class\s*=\s*'alt_p2'[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
    const tarihMetni = sinif(blok, "h5date") || metneCevir(ham2.match(/<em[^>]*>([\s\S]*?)<\/em>/)?.[1] ?? "");
    const baslik = sinif(blok, "patrol") || metneCevir(ham2.replace(/<em[\s\S]*?<\/em>/, "")).replace(/\s+/g, " ").trim();
    if (!kurum || !baslik) continue;
    const anahtar = `${sadelestir(kurum)}|${sadelestir(baslik)}`;
    if (gorulen.has(anahtar)) continue;
    gorulen.add(anahtar);
    ogeler.push({ kod: m[1], kurum, baslik, ...tarihAraligi(tarihMetni, bugun) });
  }
  return ogeler;
}

export function kamuIlanKimligi(o: Pick<ListeOgesi, "kurum" | "baslik" | "bas">): string {
  const ham = `${sadelestir(o.kurum)}|${sadelestir(o.baslik)}|${o.bas?.toISOString().slice(0, 10) ?? ""}`;
  return createHash("sha1").update(ham).digest("hex").slice(0, 20);
}

/** Session cookies from the home page response, as a Cookie header */
function cerezBasligi(cevap: Awaited<ReturnType<typeof getir>>): string {
  return cevap.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

export async function kamuIlanTara(secenekler: KamuIlanSecenekleri) {
  const { bilinenKimlikler, detaySiniri = 15 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});

  const ana = await getir(SITE);
  const cerez = cerezBasligi(ana);
  const html = await ana.text();
  const liste = listeyiAyikla(html, bugun);
  if (!liste.length) throw new Error("ilan listesi boş (sayfa yapısı değişmiş olabilir)");
  const suresiGecmemis = liste.filter((o) => !o.bit || o.bit.getTime() >= bugun.getTime());
  const sonucDegil = suresiGecmemis.filter((o) => !sonucDuyurusuMu(o.baslik));
  if (sonucDegil.length < suresiGecmemis.length) {
    log(`Kamu İlan: ${suresiGecmemis.length - sonucDegil.length} sonuç/aday listesi duyurusu atlandı (dosyası indirilmedi)`);
  }
  const duyuruDegil = sonucDegil.filter((o) => !duyuruMu(o.baslik));
  const atlanan = sonucDegil.length - duyuruDegil.length;
  if (atlanan) log(`Kamu İlan: ${atlanan} iptal/düzeltme duyurusu atlandı`);

  // Notices are taken from the whole list: one whose own date window has passed
  // still applies to an announcement that is open
  const duyurular = liste.filter((o) => duyuruMu(o.baslik) && !sonucDuyurusuMu(o.baslik));
  const kurumDuyurulari = (o: ListeOgesi) => duyurular.filter((d) => sadelestir(d.kurum) === sadelestir(o.kurum));
  const iptalEden = (o: ListeOgesi) => kurumDuyurulari(o).find((d) => tamIptalMi(d.baslik) && ayniTarihler(d, o));
  const aktif = duyuruDegil.filter((o) => !iptalEden(o));
  const iptalEdilen = duyuruDegil.length - aktif.length;
  if (iptalEdilen) log(`Kamu İlan: ${iptalEdilen} ilan iptal duyurusuyla eşleşti (aynı kurum, aynı tarihler), atlandı`);
  // A cancellation that already took its announcement out says nothing about the others
  const kullanilan = new Set(duyuruDegil.map(iptalEden).filter((d) => d !== undefined));

  let pdfHatasi = 0;
  // Downloads the file behind a `kod` and reads it with belgeOku, which tells the
  // type from the bytes and sends a scan to Claude. The role decides what counts as
  // a scan: "ana" treats a header-only text layer as one, "duyuru" accepts the short
  // notices (a real cancellation can be 245 characters). null: nothing came back
  // (an HTML page with HTTP 200, an HTTP error such as 404, which getir throws, or a timeout).
  const dosyaOku = async (o: ListeOgesi, rol: "ana" | "duyuru"): Promise<BelgeSonucu | null> => {
    const adres = `${SITE}ilanDetay.aspx?kod=${o.kod}`;
    try {
      await nazikBekle();
      const cevap = await getir(adres, { headers: { cookie: cerez, referer: SITE } });
      const tur = cevap.headers.get("content-type") ?? "";
      if (/pdf|msword|officedocument|rtf|octet-stream/i.test(tur)) {
        const etiket = `Kamu İlan${rol === "duyuru" ? " duyurusu" : ""} (${o.kurum})`;
        return await belgeOku(await cevap.arrayBuffer(), { rol, etiket, log, gorselIzinli: true });
      }
      await cevap.arrayBuffer(); // HTML page: the session expired or the markup changed
      log(`Kamu İlan: PDF yerine başka içerik geldi (${o.kurum}, ${tur || "tür yok"}): ${adres}`);
    } catch (e) {
      log(`Kamu İlan: PDF okunamadı (${o.kurum}): ${(e as Error).message}`);
    }
    pdfHatasi++;
    return null;
  };
  // Each notice is downloaded at most once per run, and only when a new
  // announcement of its institution is about to be stored (at most 8 extra
  // requests with the 12.11.2026 list)
  const duyuruMetinleri = new Map<string, string>();

  const ilanlar: HamIlan[] = [];
  let taranmisSayisi = 0;
  let notluSayisi = 0;
  for (const o of aktif) {
    const kimlik = kamuIlanKimligi(o);
    if (bilinenKimlikler.has(kimlik)) continue;
    if (ilanlar.length >= detaySiniri) break;

    // A scan (no text, or only a header line) is read from its page images by Claude
    // inside belgeOku; when that fails in part, belgeOku passes on what it read with a
    // visible "okunamadı" marker, and the record's "taranmis" status brings a retry
    const dosya = await dosyaOku(o, "ana");
    const metin = dosya?.metin ?? "";
    const taranmis = dosya?.durum === "taranmis" || dosya?.durum === "buyuk";
    if (dosya && !metin) log(`Kamu İlan: ilan dosyası okunamadı (${o.kurum}): ${dosya.neden ?? dosya.durum}`);
    if (taranmis) taranmisSayisi++;
    const notlar: string[] = [];
    for (const d of kurumDuyurulari(o).filter((d) => !kullanilan.has(d))) {
      if (!duyuruMetinleri.has(d.kod)) duyuruMetinleri.set(d.kod, (await dosyaOku(d, "duyuru"))?.metin ?? "");
      notlar.push(duyuruNotu(d, duyuruMetinleri.get(d.kod) ?? ""));
    }
    if (notlar.length) notluSayisi++;
    // A failed download gets the scanned note too: the scorer must know the text exists but was not read
    const govde = metin || (taranmis || !dosya ? TARANMIS_PDF_NOTU : okunamadiNotu(dosya.neden ?? dosya.durum));
    // Notices first (they may cancel or change the ad), then the announcement. Both are
    // kept whole; the class cap is the technical safety ceiling, past which a cut says
    // "[… N karakter kısaltıldı]"
    const bolumler: Bolum[] = [
      // A notice quotes the announcement; it must not be merged into it as a near-duplicate
      ...notlar.map((n) => ({ metin: n, oncelik: 10, tavan: EK_TAVANI.ilan, ayriTut: true })),
      { metin: govde, oncelik: 20, tavan: EK_TAVANI.ilan },
    ];
    const aciklama = aciklamaKur(bolumler);
    const kayit: EkKaydi = dosya
      ? { ad: "İlan dosyası", sinif: "ilan", tur: dosya.tur, durum: dosya.durum, karakter: metin.length, ...(dosya.neden ? { neden: dosya.neden } : {}) }
      : { ad: "İlan dosyası", sinif: "ilan", durum: "indirilemedi" };

    ilanlar.push({
      kaynak: "kamuilan",
      kaynakId: kimlik,
      baslik: `${o.kurum}: ${o.baslik}`,
      sirket: o.kurum,
      // Most announcements cover many provinces (or say it only inside the PDF);
      // leaving it empty means "unknown", so the city filter does not drop it
      sehir: undefined,
      aciklama: aciklama || undefined,
      url: SITE,
      yayinTarihi: o.bas?.toISOString(),
      sonBasvuru: o.bit?.toISOString(),
      // The `kod` link is session-bound, so the file record carries no URL
      ham: { kurum: o.kurum, baslik: o.baslik, pdf: Boolean(metin), taranmis, duyuruNotu: notlar.length, ekler: [kayit], ekSurumu: 4 },
    });
  }
  if (notluSayisi) log(`Kamu İlan: ${notluSayisi} ilanın açıklamasına kurumun iptal/düzeltme duyurusu eklendi`);
  if (taranmisSayisi) log(`Kamu İlan: ${taranmisSayisi} ilanın PDF'i taranmış görüntü, metni okunamadı`);
  if (pdfHatasi) log(`Kamu İlan: ${pdfHatasi} ilanın PDF'i okunamadı, yalnız başlıkla değerlendirilecek`);
  return { ilanlar, gorulen: aktif.length };
}

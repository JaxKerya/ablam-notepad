// Kamu İlan collector — kamuilan.sbb.gov.tr (Presidency of Strategy and Budget).
//
// One page listing every active public-sector hiring announcement. The home
// page server-renders all of them as <a href='ilanDetay.aspx?kod=…'> in two
// markups: the headline slider (black / patrol / h5date spans) and the full
// list (alt_p1 / alt_p2 paragraphs, dates in <em>). The same announcement can
// appear in both, so items are de-duplicated by institution + title + dates (an
// institution's second same-titled announcement with other dates is its own item).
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
import { sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import { belgeOku, katla, type BelgeSonucu } from "./belge";
import { belgeAdresiMi, belgeSakla, depoAcikMi, type BelgeAdresi } from "./belgedepo";
import { EK_TAVANI, aciklamaKur, kisiselListeMi, type Bolum, type EkKaydi } from "./ekler";
import { getir, metneCevir, nazikBekle } from "./http";
import {
  metinHedefi,
  metinTarihleri,
  takipAdaylari,
  takipHedefi,
  takipTuru,
  tamIptalMi as tumIlaniIptalMi,
  yalinDuyuruMu,
  type KayitliIlan,
  type TakipBaglantisi,
} from "./takip";

/** Also the url of an ad whose PDF has no copy in the bucket (worker/kaynaklar/belgedepo.ts) */
export const KAMU_ILAN_ANA_SAYFA = "https://kamuilan.sbb.gov.tr/";
const SITE = KAMU_ILAN_ANA_SAYFA;

// Notices about an earlier announcement, not announcements: "İPTAL İLANI",
// "KADRO İPTAL İLANI", "DÜZELTME İLANI" and the site's own typo "DÜLETME
// İLANI" (8 of the 91 live items on 12.11.2026). Their PDFs are a few hundred
// characters with no position in them, so they were being downloaded and scored
// as if they were job ads. The pattern needs the word İLANI right after, so a
// real ad that merely mentions a correction in a longer title is kept.
// Extensions ("SÜRE UZATIM İLANI") and "ZEYİLNAME" too: 14.12.2026 an extension of İçişleri's
// 1170 4/B call was stored as an ad, scored on its three lines and shown with the notice's
// own listing dates as the deadline.
const DUYURU_BASLIGI = /(?:^|\s)(?:(?:iptal|düzeltme|dületme|uzatım[ıi]?|uzatma)\s+ilan[ıi]|zeyilname(?:si)?)(?:\s|$)/;

export function duyuruMu(baslik: string): boolean {
  return DUYURU_BASLIGI.test(baslik.toLocaleLowerCase("tr"));
}

// Results and candidate lists name people: such a notice is not an ad and its file
// is never downloaded (none in the list on 10.12.2026; also used by iskurkamu.ts).
// "mülakat"/"sözlü sınav" are left out on purpose: real ads name their exam stages.
const SONUC_BASLIGI = /sonuc|kazanan|asil (ve )?yedek|yedek liste|aday listesi|sinava (girecek|cagrilan|davet)|basari sirasi|isim listesi/;

export function sonucDuyurusuMu(baslik: string): boolean {
  // "KPSS (B) Sonuçlarına Göre Memur Alımı" is an intake (lib/kariyer.ts sonucaGoreAlimMi)
  if (sonucaGoreAlimMi(baslik)) return false;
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
  /** Stored open ads, for linking later notices to them (worker/takip.ts) */
  kayitlilar?: KayitliIlan[];
  /** Notices already linked to any stored ad of the source; never linked again */
  bagliDuyurular?: ReadonlySet<string>;
  /** Notices downloaded per run for stored ads */
  takipSiniri?: number;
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
  /** Date keys seen per institution + title */
  const gorulen = new Map<string, Set<string>>();
  for (const m of html.matchAll(/<a href='ilanDetay\.aspx\?kod=([^']+)'[^>]*>([\s\S]*?)<\/a>/g)) {
    const blok = m[2];
    const kurum = sinif(blok, "black") || sinif(blok, "alt_p1");
    // In the list markup the dates sit in an <em> inside alt_p2
    const ham2 = blok.match(/class\s*=\s*'alt_p2'[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
    const tarihMetni = sinif(blok, "h5date") || metneCevir(ham2.match(/<em[^>]*>([\s\S]*?)<\/em>/)?.[1] ?? "");
    const baslik = sinif(blok, "patrol") || metneCevir(ham2.replace(/<em[\s\S]*?<\/em>/, "")).replace(/\s+/g, " ").trim();
    if (!kurum || !baslik) continue;
    // Same institution and title with other dates is another announcement (Mersin
    // Üniversitesi's three "DÜZELTME İLANI"s of 4, 8 and 10 December, 13.12.2026). The
    // first item of a group stays the one kept, so stored ids (kamuIlanKimligi) do not
    // change; an item without dates still counts as a copy of any same-titled one.
    const tarihler = tarihAraligi(tarihMetni, bugun);
    const anahtar = `${sadelestir(kurum)}|${sadelestir(baslik)}`;
    const tarihAnahtari = tarihler.bas ? `${gunu(tarihler.bas)}|${gunu(tarihler.bit)}` : "";
    const onceki = gorulen.get(anahtar);
    if (onceki && (!tarihAnahtari || onceki.has(tarihAnahtari) || onceki.has(""))) continue;
    gorulen.set(anahtar, (onceki ?? new Set()).add(tarihAnahtari));
    ogeler.push({ kod: m[1], kurum, baslik, ...tarihler });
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

/** Notices whose text was read and matched no stored ad; not read again while the worker runs */
const metniDenenen = new Set<string>();
/** Notice texts read per run only to find the ad a bare-titled notice refers to */
const METIN_SINIRI = 5;
/** PDF downloads per run for stored open ads that have no copy in the bucket yet (worker/kaynaklar/belgedepo.ts) */
const BELGE_DOLDURMA_SINIRI = 15;
/** Ads whose file could not be copied (not a PDF, too large, refused): not downloaded again while the worker runs */
const kopyalanamayan = new Set<string>();
/** The response types dosyaOku reads as a file */
const DOSYA_TURU = /pdf|msword|officedocument|rtf|octet-stream/i;

export async function kamuIlanTara(secenekler: KamuIlanSecenekleri) {
  const { bilinenKimlikler, detaySiniri = 15, takipSiniri = 5 } = secenekler;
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
  // Also any title that is only a notice word ("SÜRE UZATIMI", "İLAN SÜRESİ UZATIMI")
  const duyuruDegil = sonucDegil.filter((o) => !duyuruMu(o.baslik) && !yalinDuyuruMu(o.baslik, o.kurum));
  const atlanan = sonucDegil.length - duyuruDegil.length;
  if (atlanan) log(`Kamu İlan: ${atlanan} iptal/düzeltme duyurusu atlandı`);

  // Notices are taken from the whole list: one whose own date window has passed
  // still applies to an announcement that is open. Extensions are left out: they refer to
  // an earlier announcement, never to one stored now, and change nothing a new ad needs
  // (the follow-up loop below links them to their ad)
  const duyurular = liste.filter((o) => duyuruMu(o.baslik) && !sonucDuyurusuMu(o.baslik) && takipTuru(o.baslik) !== "uzatma");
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
  // sakla: receives a copy of the file's bytes before they are read (belgedepo.ts keeps
  // the PDF so that "İlanı aç" can open it)
  const dosyaOku = async (o: ListeOgesi, rol: "ana" | "duyuru", sakla?: (veri: ArrayBuffer) => void): Promise<BelgeSonucu | null> => {
    const adres = `${SITE}ilanDetay.aspx?kod=${o.kod}`;
    try {
      await nazikBekle();
      const cevap = await getir(adres, { headers: { cookie: cerez, referer: SITE } });
      const tur = cevap.headers.get("content-type") ?? "";
      if (DOSYA_TURU.test(tur)) {
        const etiket = `Kamu İlan${rol === "duyuru" ? " duyurusu" : ""} (${o.kurum})`;
        const veri = await cevap.arrayBuffer();
        sakla?.(veri.slice(0));
        return await belgeOku(veri, { rol, etiket, log, gorselIzinli: true });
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

  // The list's deadline for known ads: a later one (an extension) moves the stored date
  const sonGunler = aktif.flatMap((o) => {
    const kimlik = kamuIlanKimligi(o);
    return bilinenKimlikler.has(kimlik) && o.bit ? [{ kaynakId: kimlik, sonBasvuru: o.bit.toISOString() }] : [];
  });

  const ilanlar: HamIlan[] = [];
  // Stored ads whose url now points at the copy of their PDF (ana.ts writes them)
  const belgeler: BelgeAdresi[] = [];
  let taranmisSayisi = 0;
  let notluSayisi = 0;
  // Two list rows with the same institution, title and start day share an id (only one
  // can be stored): the second is not downloaded, so its PDF never replaces the first's
  const islenen = new Set<string>();
  for (const o of aktif) {
    const kimlik = kamuIlanKimligi(o);
    if (bilinenKimlikler.has(kimlik) || islenen.has(kimlik)) continue;
    if (ilanlar.length >= detaySiniri) break;
    islenen.add(kimlik);

    // A scan (no text, or only a header line) is read from its page images by Claude
    // inside belgeOku; when that fails in part, belgeOku passes on what it read with a
    // visible "okunamadı" marker, and the record's "taranmis" status brings a retry
    let bayt: ArrayBuffer | null = null;
    const dosya = await dosyaOku(o, "ana", (b) => {
      bayt = b;
    });
    // The PDF's copy in the bucket is the ad's link; the home page when it cannot be stored
    const belgeUrl = bayt ? await belgeSakla(kimlik, bayt, log) : null;
    // A re-read ad (yenidenoku.ts) is already stored: its row gets the address too
    if (belgeUrl) belgeler.push({ kaynakId: kimlik, url: belgeUrl });
    const metin = dosya?.metin ?? "";
    const taranmis = dosya?.durum === "taranmis" || dosya?.durum === "buyuk";
    if (dosya && !metin) log(`Kamu İlan: ilan dosyası okunamadı (${o.kurum}): ${dosya.neden ?? dosya.durum}`);
    if (taranmis) taranmisSayisi++;
    const notlar: string[] = [];
    const eklenenDuyurular = kurumDuyurulari(o).filter((d) => !kullanilan.has(d));
    for (const d of eklenenDuyurular) {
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
      url: belgeUrl ?? SITE,
      yayinTarihi: o.bas?.toISOString(),
      sonBasvuru: o.bit?.toISOString(),
      // The `kod` link is session-bound, so the file record carries no URL
      ham: {
        kurum: o.kurum,
        baslik: o.baslik,
        pdf: Boolean(metin),
        taranmis,
        duyuruNotu: notlar.length,
        // The notices already in the text: a later run does not link them again (worker/takip.ts)
        takip: eklenenDuyurular.map((d) => ({ kimlik: kamuIlanKimligi(d), baslik: d.baslik, tarih: gunu(d.bas) || undefined })),
        ekler: [kayit],
        ekSurumu: 4,
      },
    });
  }

  // Notices published after an ad was stored: linked to it (worker/takip.ts). The title
  // never names the announcement, so a bare "DÜZELTME İLANI" is linked only when the
  // institution has one stored open ad, and a whole cancellation closes an ad only when
  // its date range is the ad's own (the rule used above for new ads).
  const takipler: TakipBaglantisi[] = [];
  let metinOkunan = 0;
  // Institutions with an announcement in the list that is not stored yet (held back by
  // detaySiniri or new this run): an extension of it is not given up on while it waits
  const bekleyenKurumlar = new Set(aktif.filter((o) => !bilinenKimlikler.has(kamuIlanKimligi(o))).map((o) => sadelestir(o.kurum)));
  const kayitli = (secenekler.kayitlilar ?? []).filter((a) => bilinenKimlikler.has(a.kaynakId));
  const takipDuyurulari = kayitli.length
    ? liste.filter(
        (o) =>
          !sonucDuyurusuMu(o.baslik) &&
          takipTuru(o.baslik) &&
          (duyuruMu(o.baslik) || yalinDuyuruMu(o.baslik, o.kurum) || /zeyilname|suresi? uzatim/.test(sadelestir(o.baslik)))
      )
    : [];
  for (const d of takipDuyurulari) {
    if (takipler.length >= takipSiniri) break;
    const tur = takipTuru(d.baslik);
    if (!tur) continue;
    const dk = kamuIlanKimligi(d);
    if (secenekler.bagliDuyurular?.has(dk)) continue;
    const gun = gunu(d.bas);
    // Matched against every stored ad, so an ad that already carries the notice still
    // counts for the one-stored-ad rule; it is only not linked twice. An ad past its
    // deadline is a candidate for an extension only.
    const tumAdaylar = kayitli.filter((a) => a.kaynakId !== dk);
    const adaylar = takipAdaylari(tumAdaylar, tur);
    const kurum = sadelestir(d.kurum);
    const tarihi = tumIlaniIptalMi(d.baslik) && gun
      ? adaylar.filter((a) => sadelestir(a.kurum) === kurum && a.yayin === gun && a.sonBasvuru === gunu(d.bit))
      : [];
    let hedef = tarihi.length === 1 ? tarihi[0] : takipHedefi({ kurum: d.kurum, baslik: d.baslik, tarih: gun || null, tur }, tumAdaylar)?.hedef;
    // An extension whose title names nothing ("SÜRE UZATIM İLANI") of an institution with
    // several stored ads: its text names the announcement by its dates (worker/kaynaklar/
    // takip.ts metinHedefi). At most METIN_SINIRI texts per run; a notice whose text was
    // read is not read again while the worker runs unless it was only held back this run.
    let metinOkundu = false;
    if (!hedef && tur === "uzatma" && !metniDenenen.has(dk) && metinOkunan < METIN_SINIRI) {
      if (!duyuruMetinleri.has(d.kod)) {
        metinOkunan++;
        duyuruMetinleri.set(d.kod, (await dosyaOku(d, "duyuru"))?.metin ?? "");
      }
      metinOkundu = Boolean(duyuruMetinleri.get(d.kod));
      hedef = metinHedefi({ kurum: d.kurum, metin: duyuruMetinleri.get(d.kod) ?? "", tarih: gun || null, tur }, tumAdaylar) ?? undefined;
    }
    // Given up on for the life of the worker: the text was read (or downloaded for a
    // rejected expired target) and nothing can change by the next run
    const birak = (okundu = metinOkundu) => {
      if (okundu && !bekleyenKurumlar.has(kurum)) metniDenenen.add(dk);
    };
    // One notice per ad and run; the next run sees the rest (the ad stays a candidate, so
    // the one-stored-ad rule still sees the institution's other ads)
    if (!hedef || hedef.takip.includes(dk) || ilkKayittaEklendi(hedef, gun)) {
      birak();
      continue;
    }
    const secilen = hedef;
    if (takipler.some((t) => t.hedefKaynakId === secilen.kaynakId)) continue;
    // An expired target already rejected for this notice: its file is not downloaded again
    if (secilen.suresiGecti && metniDenenen.has(dk)) continue;
    if (!duyuruMetinleri.has(d.kod)) duyuruMetinleri.set(d.kod, (await dosyaOku(d, "duyuru"))?.metin ?? "");
    const metin = duyuruMetinleri.get(d.kod) ?? "";
    // The new deadline as the notice states it. Not the list row's end: that is the
    // notice's own listing window (24.12.2026 for an extension to 18.12.2026)
    const yeniSon = tur === "uzatma" ? metinTarihleri(metin).uzatma : undefined;
    // An expired ad is linked only when the notice moves its deadline later
    if (secilen.suresiGecti && !(yeniSon && secilen.sonBasvuru && yeniSon > secilen.sonBasvuru.slice(0, 10))) {
      birak(Boolean(metin));
      continue;
    }
    takipler.push({
      hedefKaynakId: secilen.kaynakId,
      duyuruKimligi: dk,
      baslik: d.baslik,
      tur,
      tamIptal: tarihi.length === 1,
      metin,
      ...(gun ? { tarih: gun } : {}),
      // takipleriUygula applies it only when later than the stored date (dahaGecTarih)
      ...(yeniSon ? { sonBasvuru: yeniSon } : {}),
    });
  }
  // Stored ads still in the list with no copy of their PDF yet (stored before 14.12.2026, or
  // the upload failed): their file is downloaded again, at most BELGE_DOLDURMA_SINIRI per run
  if (depoAcikMi()) {
    const eksik = new Set(kayitli.filter((a) => !belgeAdresiMi(a.url)).map((a) => a.kaynakId));
    // Handled this run (new ads, and both rows of a shared id): tried once
    const ele = new Set([...belgeler.map((b) => b.kaynakId), ...islenen]);
    let denenen = 0;
    for (const o of aktif) {
      if (denenen >= BELGE_DOLDURMA_SINIRI || !depoAcikMi()) break;
      const kimlik = kamuIlanKimligi(o);
      if (!eksik.has(kimlik) || ele.has(kimlik) || kopyalanamayan.has(kimlik)) continue;
      ele.add(kimlik);
      denenen++;
      let url: string | null = null;
      try {
        await nazikBekle();
        const cevap = await getir(`${SITE}ilanDetay.aspx?kod=${o.kod}`, { headers: { cookie: cerez, referer: SITE } });
        const veri = await cevap.arrayBuffer();
        // belgeSakla keeps only real PDFs (by their first bytes), whatever the type says
        if (DOSYA_TURU.test(cevap.headers.get("content-type") ?? "")) url = await belgeSakla(kimlik, veri, log);
      } catch (e) {
        log(`Kamu İlan: PDF kopyası için indirilemedi (${o.kurum}): ${(e as Error).message}`);
      }
      if (url) belgeler.push({ kaynakId: kimlik, url });
      // A missing bucket is retried after its back-off; any other failure is not retried
      else if (depoAcikMi()) kopyalanamayan.add(kimlik);
    }
  }
  if (notluSayisi) log(`Kamu İlan: ${notluSayisi} ilanın açıklamasına kurumun iptal/düzeltme duyurusu eklendi`);
  if (taranmisSayisi) log(`Kamu İlan: ${taranmisSayisi} ilanın PDF'i taranmış görüntü, metni okunamadı`);
  if (pdfHatasi) log(`Kamu İlan: ${pdfHatasi} ilanın PDF'i okunamadı, yalnız başlıkla değerlendirilecek`);
  return { ilanlar, gorulen: aktif.length, sonGunler, takipler, belgeler };
}

/**
 * Ads stored before ham.takip was kept: the notices of the institution listed when the
 * ad was stored were put in its text then (duyuruNotu), so only a notice that started
 * after the ad was first seen is new to it. Same day: new unless notes were attached.
 */
function ilkKayittaEklendi(a: KayitliIlan, gun: string): boolean {
  if (a.takipBilinir) return false;
  const ilk = a.gorulme.slice(0, 10);
  if (!gun || !ilk) return a.duyuruNotu > 0;
  return gun < ilk || (gun === ilk && a.duyuruNotu > 0);
}

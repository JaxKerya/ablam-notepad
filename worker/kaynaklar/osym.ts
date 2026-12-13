// ÖSYM collector — www.osym.gov.tr/Duyurular/Index.
//
// Not a job board: this watches the announcement list for the moment a KPSS
// placement round opens ("KPSS-2026/2 ... Tercih Kılavuzu ve Tablolar",
// "... Adaylardan Tercih Alınması"). Each round lists hundreds of önlisans (P93)
// posts province by province in its guide, and the preference window is about a
// week, so missing the announcement means missing the round.
//
// The list is one server-rendered page (measured 12.11.2026: 749 KB, 470 rows,
// about ten months back). Every row is
//   <a class="duyuru-list-item" href="/slug" data-search-text="Title dd.MM.yyyy d Ay yyyy" title="Title">
// Only 4 of the 470 rows were placement-round openings, so the title filter is
// strict and nothing else on the page is ever fetched. The site has no
// robots.txt (302 to the home page); one list request per run plus one detail
// request per new announcement.
//
// Attachments (10.12.2026): general rounds' PDFs are not read here, worker/kpss/yukle.ts
// parses them into the Tercih Rehberi. An institution's own round gets its kılavuz and
// nitelik PDFs read whole (about 40k and 15k characters); its TABLO-1/2/3 files are
// 100-250 pages each (up to 995k characters, sorted by province) and are never fetched.
// That is a known gap, left as it is for now (12.12.2026): one table alone nears the
// model's whole capacity, so TABLO-2's önlisans rows need a filtering path of their own.

import type { HamIlan } from "../../lib/kariyer";
import { EK_TAVANI, aciklamaKur, ekleriOku, type Bolum, type EkAdayi, type EkKaydi } from "./ekler";
import { getir, metneCevir, nazikBekle, varliklariCoz } from "./http";

const SITE = "https://www.osym.gov.tr";
const LISTE = `${SITE}/Duyurular/Index`;

/** First line of every description: tells the scoring model and the reader what this record is */
const ACIKLAMA_BASI =
  "ÖSYM KPSS tercih duyurusu: bu yerleştirmede önlisans (P93) kadroları tercih kılavuzunda il il listelenir.";

// A placement round is always named "KPSS-<year>/<n>". The exam itself is
// "<year>-KPSS Ön Lisans ...", so this one pattern drops application, entry
// document, answer key and score announcements. The lookbehind keeps
// "2026-EKPSS/Kura" (disabled-candidate placement) out.
const YERLESTIRME_TURU = /(?<![a-zçğıöşü])kpss[\s-]*(20\d{2})\s*\/\s*(\d{1,2})/;
// Opening of a round: preferences, guide, or placement being made...
const ACILIS = /tercih|kılavuz|yerleştir/;
// ...but not what comes after it closes (results, statistics, rankings).
const KAPANIS = /sonuç|sayısal bilgi|sıralama|en küçük|en büyük|itiraz/;
// General rounds; anything else is a single institution's round, which may have no önlisans post.
const GENEL_TUR = /bazı kamu kurum/;
// Follow-up notices of an open round ("… Tercih Yapan/Yapacak Olan Adayların Dikkatine!"):
// their attachments are never downloaded
const TAKIP = /dikkatine/;

// dokuman.osym.gov.tr answers a browser-like User-Agent with an HTTP-200 block page;
// documents are requested as what we are (same rule as worker/kpss/yukle.ts BELGE_BASLIKLARI)
const BELGE_BASLIKLARI = { "user-agent": "node" };

const AYLAR = ["ocak", "şubat", "mart", "nisan", "mayıs", "haziran", "temmuz", "ağustos", "eylül", "ekim", "kasım", "aralık"];
const AY_DESENI = AYLAR.join("|");

// Named entities the detail pages use that http.ts varliklariCoz does not know
const EK_VARLIKLAR: Record<string, string> = {
  rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "...",
  acirc: "â", Acirc: "Â", icirc: "î", Icirc: "Î", ucirc: "û", Ucirc: "Û",
};
const varliklar = (metin: string) => varliklariCoz(metin).replace(/&([a-z]+);/gi, (m, ad) => EK_VARLIKLAR[ad] ?? m);

export interface OsymSecenekleri {
  bilinenKimlikler?: Set<string>;
  /** Announcements older than this many days are ignored (a round is over well before) */
  gunSiniri?: number;
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (m: string) => void;
}

export interface OsymDuyurusu {
  /** Path without the leading slash; stable id of the announcement */
  slug: string;
  baslik: string;
  tarih: Date | null;
}

/** Parses every row of the announcement list, newest first as on the page */
export function osymListesi(html: string): OsymDuyurusu[] {
  const ogeler: OsymDuyurusu[] = [];
  const gorulen = new Set<string>();
  for (const m of html.matchAll(/<a\s+class="duyuru-list-item"([^>]*)>/g)) {
    const oznitelik = (ad: string) => varliklar(m[1].match(new RegExp(`\\b${ad}="([^"]*)"`))?.[1] ?? "");
    const slug = oznitelik("href").replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
    const baslik = oznitelik("title").replace(/\s+/g, " ").trim();
    if (!slug || !baslik || gorulen.has(slug)) continue;
    gorulen.add(slug);
    // data-search-text ends with "dd.MM.yyyy d Ay yyyy"; the last numeric date is the publication day
    const t = [...oznitelik("data-search-text").matchAll(/(\d{2})\.(\d{2})\.(\d{4})/g)].pop();
    ogeler.push({ slug, baslik, tarih: t ? new Date(Date.UTC(Number(t[3]), Number(t[2]) - 1, Number(t[1]))) : null });
  }
  return ogeler;
}

/** True for the opening of a KPSS placement round (preferences / guide), false for everything else */
export function tercihDuyurusuMu(baslik: string): boolean {
  const b = baslik.toLocaleLowerCase("tr");
  return YERLESTIRME_TURU.test(b) && ACILIS.test(b) && !KAPANIS.test(b);
}

/**
 * Last day of the preference window, when the text states exactly one.
 * Two wordings were seen (KPSS-2026/1): "9-16 Temmuz 2026 tarihleri arasında"
 * and "16 Temmuz 2026 tarihinde saat 23.59'da sona erecektir". If they
 * disagree, or neither appears, nothing is returned: a wrong deadline is worse
 * than a missing one.
 */
export function sonTercihGunu(metin: string): Date | null {
  const m = metin.toLocaleLowerCase("tr");
  const gunler = new Set<string>();
  const ekle = (gun: string, ay: string, yil: string) =>
    gunler.add(`${yil}-${String(AYLAR.indexOf(ay) + 1).padStart(2, "0")}-${gun.padStart(2, "0")}`);
  const aralik = new RegExp(`\\d{1,2}(?:\\s+(?:${AY_DESENI}))?(?:\\s+20\\d{2})?\\s*[-–]\\s*(\\d{1,2})\\s+(${AY_DESENI})\\s+(20\\d{2})`, "g");
  for (const a of m.matchAll(aralik)) ekle(a[1], a[2], a[3]);
  const bitis = new RegExp(`(\\d{1,2})\\s+(${AY_DESENI})\\s+(20\\d{2})\\s+tarihinde(?:\\s+saat\\s+[\\d.:]+\\S*)?\\s+(?:sona|bit)`, "g");
  for (const a of m.matchAll(bitis)) ekle(a[1], a[2], a[3]);
  if (gunler.size !== 1) return null;
  // 23:59 Turkey time (UTC+3, no daylight saving)
  return new Date(`${[...gunler][0]}T23:59:00+03:00`);
}

interface Detay {
  metin: string;
  /** The guide/table PDF links, which the text alone would lose */
  belgeler: { ad: string; url: string }[];
}

/** Body of an announcement page: text plus its PDF links */
function detayOku(html: string): Detay {
  const bas = html.indexOf('class="row content"');
  if (bas < 0) return { metin: "", belgeler: [] };
  // The side menu column follows the text column; cut at its opening tag. Without the
  // marker (a layout change) the body runs to the page footer, or the end of the page:
  // a fixed 60k of HTML could lose a long notice's end, where the PDF links usually are
  const menu = html.indexOf("sinavGrubuYanMenu", bas);
  const son = menu > 0 ? html.lastIndexOf('class="col-sm-3"', menu) : -1;
  const altbilgi = html.slice(bas).search(/<footer\b/i);
  const bitis = son > 0 ? html.lastIndexOf("<", son) : altbilgi > 0 ? bas + altbilgi : html.length;
  const govde = html.slice(html.indexOf(">", bas) + 1, bitis);
  const metin = varliklar(metneCevir(govde))
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  const belgeler: Detay["belgeler"] = [];
  for (const a of govde.matchAll(/<a\b[^>]*href="([^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    // An empty link text is skipped: the 2026/1 page hides a stale 2015 guide behind one
    const ad = varliklar(metneCevir(a[2])).replace(/\s+/g, " ").trim();
    if (ad) belgeler.push({ ad, url: a[1].startsWith("//") ? `https:${a[1]}` : a[1] });
  }
  return { metin, belgeler };
}

/** Folded for matching link texts ("TABLO-2 ÖN LİSANS", "Aranan Nitelikler") */
const sade = (s: string) => s.toLocaleLowerCase("tr").replace(/[ıİ]/g, "i").normalize("NFD").replace(/[̀-ͯ]/g, "");

/**
 * An institution's own round: reads the round's kılavuz and nitelik PDFs, never its
 * position tables. Only links into the round's own folder
 * (dokuman.osym.gov.tr/pdfdokuman/<yyyy>/KPSS/TERCIH<n>/) are taken.
 */
async function kurumaOzelEkler(
  belgeler: Detay["belgeler"],
  tur: { yil: string; no: string },
  sayfaUrl: string,
  log: (m: string) => void
): Promise<{ bolumler: Bolum[]; kayit: EkKaydi[]; ozetSatiri: string; tablolar: string[] }> {
  const klasor = new RegExp(`/pdfdokuman/${tur.yil}/kpss/tercih0*${Number(tur.no)}/`, "i");
  const adaylar: EkAdayi[] = [];
  const tablolar: string[] = [];
  for (const b of belgeler) {
    const ad = sade(b.ad);
    if (!klasor.test(b.url)) continue;
    // The class is given here because ÖSYM's titles ("Genel Bilgiler") say little to
    // ekSinifi; anything else (e.g. "Özel Koşullar") is left to ekSinifi
    const sinif = /kilavuz|genel bilgi/.test(ad) ? "kilavuz" : /nitelik/.test(ad) ? "sart" : undefined;
    // TABLO-1/2/3: hundreds of pages each, rows sorted by province
    if (!sinif && /\btablo/.test(ad)) {
      // "TABLO-2. 657 SAYILI DMK'NIN 4/B …" -> "TABLO-2"
      tablolar.push(b.ad.match(/^tablo\s*-?\s*\d+/i)?.[0] ?? b.ad.slice(0, 60));
      continue;
    }
    adaylar.push({ url: b.url, ad: b.ad, ...(sinif ? { sinif } : {}) });
  }
  const atlanan = belgeler.length - adaylar.length - tablolar.length;
  if (atlanan) log(`ÖSYM: turun klasörü dışındaki ${atlanan} PDF bağlantısı okunmadı (${sayfaUrl})`);
  if (!adaylar.length) return { bolumler: [], kayit: [], ozetSatiri: "", tablolar };
  const sonuc = await ekleriOku(adaylar, {
    etiket: "ÖSYM",
    log,
    taban: sayfaUrl,
    indir: async (u) => {
      const bayt = await (await getir(u, { headers: BELGE_BASLIKLARI }, 60_000)).arrayBuffer();
      // A block page comes with HTTP 200; never retried under another identity
      if (Buffer.from(bayt.slice(0, 5)).toString("latin1") !== "%PDF-") throw new Error("PDF yerine başka bir yanıt geldi");
      return bayt;
    },
    // The guide holds the round's rules (which KPSS year, P93 for önlisans, dates): read
    // early and whole (about 40k characters; was cut at 10k, then 30k). The class cap is
    // the safety ceiling
    oncelik: { kilavuz: 30 },
  });
  return { ...sonuc, tablolar };
}

/**
 * One announcement page -> ad record. Exported for dry runs on past rounds (the
 * list page only reaches back to January); the scanner calls it for each new row.
 */
export async function osymIlani(d: OsymDuyurusu, html: string, log: (m: string) => void = () => {}): Promise<HamIlan> {
  const url = `${SITE}/${d.slug}`;
  const { metin, belgeler } = detayOku(html);
  // A page that loads but yields no text is a layout change, not a transient
  // error: retrying would never succeed, so the notice still goes out with its link.
  if (!metin) log(`ÖSYM: duyuru metni ayrıştırılamadı, yalnızca başlık kaydediliyor (${d.baslik.slice(0, 60)})`);

  const b = d.baslik.toLocaleLowerCase("tr");
  const turEslesme = b.match(YERLESTIRME_TURU);
  const genel = GENEL_TUR.test(b);
  const takip = TAKIP.test(b);
  const son = sonTercihGunu(metin);
  const satirlar = [ACIKLAMA_BASI];
  if (genel) satirlar.push("Genel tur: önlisans kadroları ve sana uygunluğu Tercih Rehberi'nde (/kariyer/tercih) il il listelenir; kılavuz ve tablo PDF'leri burada okunmadı.");
  else satirlar.push("Kuruma özel yerleştirme: önlisans kadrosu olup olmadığı kılavuzdan ve tablolardan doğrulanmalı.");
  if (son) {
    const gun = new Date(son.getTime() + 3 * 3_600_000);
    const ay = AYLAR[gun.getUTCMonth()];
    satirlar.push(`Son tercih günü: ${gun.getUTCDate()} ${ay[0].toLocaleUpperCase("tr")}${ay.slice(1)} ${gun.getUTCFullYear()}, saat 23.59.`);
  }

  let ekler: Awaited<ReturnType<typeof kurumaOzelEkler>> = { bolumler: [], kayit: [], ozetSatiri: "", tablolar: [] };
  if (!genel && !takip && turEslesme && belgeler.length) {
    ekler = await kurumaOzelEkler(belgeler, { yil: turEslesme[1], no: turEslesme[2] }, url, log);
    if (ekler.tablolar.length)
      satirlar.push(`Tablo dosyaları okunmadı (${ekler.tablolar.join(", ")}): yüzlerce sayfalık il il kadro listeleri; önlisans kadroları TABLO-2'de.`);
  }
  if (metin) satirlar.push("", metin);
  // A follow-up notice's files are only counted: they may name candidates
  if (takip && belgeler.length) satirlar.push("", `${belgeler.length} ek dosya (takip duyurusu, okunmadı).`);
  else if (belgeler.length) satirlar.push("", "Belgeler:", ...belgeler.map((x) => `- ${x.ad}: ${x.url}`));

  return {
    kaynak: "osym",
    kaynakId: d.slug,
    baslik: d.baslik,
    sirket: "ÖSYM",
    // Nationwide placement; empty means "unknown", so the city filter does not drop it
    sehir: undefined,
    aciklama: aciklamaKur([{ metin: satirlar.join("\n"), oncelik: 10, tavan: EK_TAVANI.ilan }, ...ekler.bolumler], ekler.ozetSatiri),
    url,
    yayinTarihi: d.tarih?.toISOString(),
    sonBasvuru: son?.toISOString(),
    ham: { tur: turEslesme?.slice(1, 3).join("/"), detay: Boolean(metin), ekler: ekler.kayit, ekSurumu: 4 },
  };
}

/** "KPSS-2026/2 … Tercih Kılavuzu" -> "2026/2", the key osymIlani stores as ham.tur */
const turAnahtari = (baslik: string) => baslik.toLocaleLowerCase("tr").match(YERLESTIRME_TURU)?.slice(1, 3).join("/");
/** The round's own preference notice ("… Adaylardan Tercih Alınması") states the window */
const tercihAlinmasiMi = (baslik: string) => /tercih\s+al[ıi]n/.test(baslik.toLocaleLowerCase("tr"));
const hamTuru = (i: HamIlan) => (i.ham as { tur?: string } | undefined)?.tur;

/**
 * A round's "Tercih Kılavuzu ve Tablolar" record often states no window of its own; it
 * gets the deadline of its sibling "Tercih Alınması" record of the same round (ham.tur).
 * The sibling may be new in this run, or stored by an earlier one: then its page is read
 * once more (one request) for the date. Without a sibling date the record stays without one.
 */
async function kardesTarihiVer(
  ilanlar: HamIlan[],
  uygun: OsymDuyurusu[],
  bilinenKimlikler: Set<string>,
  log: (m: string) => void
): Promise<void> {
  const okunan = new Map<string, string | null>();
  for (const i of ilanlar) {
    const tur = hamTuru(i);
    if (i.sonBasvuru || !tur) continue;
    const kardesler = ilanlar.filter((k) => k !== i && hamTuru(k) === tur && k.sonBasvuru);
    const kardes = kardesler.find((k) => tercihAlinmasiMi(k.baslik)) ?? kardesler[0];
    let tarih = kardes?.sonBasvuru ?? null;
    let kaynak = kardes?.kaynakId;
    if (!tarih) {
      const eski = uygun.find((d) => d.slug !== i.kaynakId && bilinenKimlikler.has(d.slug) && turAnahtari(d.baslik) === tur && tercihAlinmasiMi(d.baslik));
      if (eski) {
        if (!okunan.has(eski.slug)) {
          try {
            await nazikBekle();
            const html = await (await getir(`${SITE}/${eski.slug}`)).text();
            okunan.set(eski.slug, sonTercihGunu(detayOku(html).metin)?.toISOString() ?? null);
          } catch (e) {
            log(`ÖSYM: kardeş duyuru okunamadı (${eski.baslik.slice(0, 60)}): ${(e as Error).message}`);
            okunan.set(eski.slug, null);
          }
        }
        tarih = okunan.get(eski.slug) ?? null;
        kaynak = eski.slug;
      }
    }
    if (!tarih) continue;
    i.sonBasvuru = tarih;
    i.ham = { ...(i.ham as Record<string, unknown>), sonBasvuruKaynagi: `kardes:${kaynak}` };
    log(`ÖSYM: ${i.baslik.slice(0, 60)} — son tercih günü kardeş duyurudan alındı (${tarih.slice(0, 10)})`);
  }
}

/** A general round's results announcement: its page links the "en küçük ve en büyük puanlar" PDFs */
export interface SonucDuyurusu {
  /** "2026/1" */
  donem: string;
  url: string;
}

/**
 * "KPSS-2026/1: Bazı Kamu Kurum ve Kuruluşların … Yerleştirme Sonuçlarına İlişkin Sayısal Bilgiler"
 * -> "2026/1"; null for anything else. That page (not "… Sonuçları Açıklandı") carries the
 * per-level minimum/maximum score PDFs (checked on KPSS-2025/2 and 2026/1).
 */
export function sonucDuyurusuDonemi(baslik: string): string | null {
  const b = baslik.toLocaleLowerCase("tr");
  const m = b.match(YERLESTIRME_TURU);
  return m && GENEL_TUR.test(b) && /sayısal bilgi/.test(b) ? `${m[1]}/${Number(m[2])}` : null;
}

export async function osymTara(
  secenekler: OsymSecenekleri = {}
): Promise<{ ilanlar: HamIlan[]; gorulen: number; sonucDuyurulari: SonucDuyurusu[] }> {
  const { bilinenKimlikler = new Set<string>(), gunSiniri = 45 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});

  const liste = osymListesi(await (await getir(LISTE)).text());
  if (!liste.length) throw new Error("duyuru listesi boş (sayfa yapısı değişmiş olabilir)");

  const esik = bugun.getTime() - gunSiniri * 86_400_000;
  // A row whose date could not be read is kept: better one stale notice than a missed round
  const uygun = liste.filter((d) => tercihDuyurusuMu(d.baslik) && (!d.tarih || d.tarih.getTime() >= esik));

  const ilanlar: HamIlan[] = [];
  let atlanan = 0;
  for (const d of uygun) {
    if (bilinenKimlikler.has(d.slug)) continue;
    let html: string;
    try {
      await nazikBekle();
      html = await (await getir(`${SITE}/${d.slug}`)).text();
    } catch (e) {
      // Skip instead of saving a body-less record: once the slug is stored it is
      // never fetched again, so one timeout would permanently lose the deadline
      // and the guide links. The row stays in the 45-day window; the next run retries.
      log(`ÖSYM: duyuru sayfası okunamadı, sonraki taramada yeniden denenecek (${d.baslik.slice(0, 60)}): ${(e as Error).message}`);
      atlanan++;
      continue;
    }
    ilanlar.push(await osymIlani(d, html, log));
  }
  await kardesTarihiVer(ilanlar, uygun, bilinenKimlikler, log);
  log(`ÖSYM: ${liste.length} duyuru, ${uygun.length} KPSS tercih duyurusu (son ${gunSiniri} gün), ${ilanlar.length} yeni${atlanan ? `, ${atlanan} okunamadı` : ""}`);
  // Results announcements are not stored as ads: worker/kpss/yukle.ts reads their score
  // PDF into Tercih Rehberi (kpssSonuclariniIsle), and checks itself what is already loaded
  const sonucDuyurulari = liste
    .filter((d) => !d.tarih || d.tarih.getTime() >= esik)
    .flatMap((d) => {
      const donem = sonucDuyurusuDonemi(d.baslik);
      return donem ? [{ donem, url: `${SITE}/${d.slug}` }] : [];
    });
  // gorulen is the whole list, not the matches: matches are 0 most of the year,
  // and a non-zero count is what shows the page still parses
  return { ilanlar, gorulen: liste.length, sonucDuyurulari };
}

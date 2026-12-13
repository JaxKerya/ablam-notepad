// Polis Akademisi collector — POMEM (Polis Meslek Eğitim Merkezi) intakes on www.pa.edu.tr.
//
// Not a job board: this watches the Academy's announcement list for the one POMEM intake
// a year (33. dönem, 31.12.2025: 2,000 önlisans places of which 300 for women, KPSS P93 at
// least 65, about three weeks to apply). The intake is announced on pa.edu.tr and in the
// Resmî Gazete; no copy was found on ilan.gov.tr, Kamu İlan or Kariyer Kapısı (13.12.2026),
// so without this watcher it would be missed.
//
// The list page (/Duyurular) is filled by the site's own script from a public JSON
// endpoint, which is read here directly, the way the page reads it:
//   GET /Content/DuyuruListele?Adet=<n>&DilKodu=1   newest first; 40 rows ≈ four months
//   GET /Content/HaberDetay?seo=<slug>              one announcement, its HTML in HaberIcerik
// Both answer {"sonuc":"success","data":"<JSON string of a JSON string>"}. One list
// request per run, one detail request per new matching row. The server omits its TLS
// intermediate; http.ts carries it (sectigo-dv-r36.pem).
//
// Titles seen (checked back to 2017): "33. DÖNEM POMEM GİRİŞ SINAVI ADAY BELİRLEME ÖN
// BAŞVURU DUYURUSU", "27. Dönem POMEM Başvuruları Açılmıştır!", "21. Dönem POMEM Öğrenci
// Alım İlanı". Everything after the opening (results, reserve lists, interviews, entry
// documents, training) is dropped by title.

import type { HamIlan } from "../../lib/kariyer";
import { EK_TAVANI, aciklamaKur, ekleriOku, type EkAdayi } from "./ekler";
import { getir, metneCevir, nazikBekle, varliklariCoz } from "./http";
import { sonBasvuruBul } from "./tarih";

const SITE = "https://www.pa.edu.tr";
// The page script rewrites "/Upload…" links to this host (variables.PHOTO_URL in /bundles/topjs)
const DOSYA_SITESI = "https://cdn2.pa.edu.tr";
const LISTE_ADEDI = 40;
const LISTE = `${SITE}/Content/DuyuruListele?Adet=${LISTE_ADEDI}&DilKodu=1`;
const DETAY = (seo: string) => `${SITE}/Content/HaberDetay?seo=${encodeURIComponent(seo)}`;
const SAYFA = (seo: string) => `${SITE}/duyuru/${seo}`;

/** First line of every description: tells the scoring model and the reader what this record is */
const ACIKLAMA_BASI =
  "Polis Akademisi POMEM alım duyurusu: Polis Meslek Eğitim Merkezlerine polis memuru adayı öğrenci alımı. Önlisans kontenjanı, KPSS P93 taban puanı, yaş, boy ve kilo şartları duyuruda ve kılavuzda yazılır.";

// Named entities the announcements use that http.ts varliklariCoz does not know (same set as osym.ts)
const EK_VARLIKLAR: Record<string, string> = {
  rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "...", bull: "•",
  acirc: "â", Acirc: "Â", icirc: "î", Icirc: "Î", ucirc: "û", Ucirc: "Û",
};
const varliklar = (metin: string) => varliklariCoz(metin).replace(/&([a-z]+);/gi, (m, ad) => EK_VARLIKLAR[ad] ?? m);

/** Folded for matching: lower case, Turkish letters to ASCII ("İ" breaks /i in JS) */
const sade = (s: string) => s.toLocaleLowerCase("tr").replace(/ı/g, "i").normalize("NFD").replace(/[̀-ͯ]/g, "");

const POMEM = /\bpomem\b|polis meslek egitim merkez/;
// An opening: applications, an intake, the call itself
const ALIM = /basvur|\balim|\bilan/;
// What follows an opening: results, reserve lists, interviews, documents, training, notices to admitted candidates
const SONRASI =
  /sonuc|yedek|mulakat|giris belge|sinav belge|sinav yeri|parkur|talimat|planlama|intibak|dikkatine|silahalti|egitim sonu|mezuniyet|itiraz|kesin kayit|onemli duyuru/;

/** True for a POMEM intake opening, false for everything else */
export function pomemAlimiMi(baslik: string): boolean {
  const b = sade(baslik);
  return POMEM.test(b) && ALIM.test(b) && !SONRASI.test(b);
}

export interface PomemDuyurusu {
  /** HaberSeo: the page's slug, stable id of the announcement */
  seo: string;
  baslik: string;
  tarih: Date | null;
}

interface HamDuyuru {
  HaberSeo?: string;
  HaberBaslik?: string;
  HaberTarihi?: string;
  HaberIcerik?: string;
}

/** {"sonuc":"success","data":"\"…\""} -> the payload; the site encodes it twice */
function cevabiAc<T>(govde: string, ne: string): T {
  const d = JSON.parse(govde) as { sonuc?: string; data?: string };
  if (d.sonuc !== "success" || typeof d.data !== "string") throw new Error(`${ne}: beklenmeyen cevap (sonuc=${d.sonuc ?? "yok"})`);
  let veri: unknown = JSON.parse(d.data);
  if (typeof veri === "string") veri = JSON.parse(veri);
  return veri as T;
}

/** "2025-12-31T00:00:00" (Turkey's calendar day) -> that day at 00:00 UTC */
function gun(ham?: string): Date | null {
  const m = ham?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

/** Parses the list answer, newest first as the site gives it */
export function pomemListesi(govde: string): PomemDuyurusu[] {
  const satirlar = cevabiAc<HamDuyuru[]>(govde, "duyuru listesi");
  if (!Array.isArray(satirlar)) throw new Error("duyuru listesi: dizi değil");
  const gorulen = new Set<string>();
  const ogeler: PomemDuyurusu[] = [];
  for (const s of satirlar) {
    const seo = (s.HaberSeo ?? "").trim();
    const baslik = varliklar(s.HaberBaslik ?? "").replace(/\s+/g, " ").trim();
    if (!seo || !baslik || gorulen.has(seo)) continue;
    gorulen.add(seo);
    ogeler.push({ seo, baslik, tarih: gun(s.HaberTarihi) });
  }
  return ogeler;
}

/** Relative links the way the page script resolves them: "/Upload…" lives on the file host */
function adresiCoz(href: string): string {
  const h = varliklar(href).trim();
  if (/^\/upload\//i.test(h)) return `${DOSYA_SITESI}/Upload/${h.slice("/upload/".length)}`;
  if (h.startsWith("//")) return `https:${h}`;
  if (h.startsWith("/")) return `${SITE}${h}`;
  return h;
}

/** Announcement HTML -> text plus its links (the guide, forms) */
function icerikOku(html: string): { metin: string; baglantilar: { ad: string; url: string }[] } {
  const metin = varliklar(metneCevir(html))
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  const baglantilar: { ad: string; url: string }[] = [];
  for (const a of html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const ad = varliklar(metneCevir(a[2])).replace(/\s+/g, " ").trim();
    baglantilar.push({ ad, url: adresiCoz(a[1]) });
  }
  return { metin, baglantilar };
}

/**
 * One announcement's detail answer -> ad record. Exported for dry runs on past intakes
 * (the list endpoint is asked for about four months only).
 */
export async function pomemIlani(d: PomemDuyurusu, govde: string, log: (m: string) => void = () => {}): Promise<HamIlan> {
  const url = SAYFA(d.seo);
  let icerik = "";
  try {
    icerik = cevabiAc<HamDuyuru>(govde, "duyuru").HaberIcerik ?? "";
  } catch (e) {
    log(`Polis Akademisi: duyuru cevabı çözülemedi (${(e as Error).message})`);
  }
  const { metin, baglantilar } = icerikOku(icerik);
  // A detail that loads but yields no text is most likely a layout change: the notice
  // still goes out with its link, and yenidenoku.ts reads the short record again daily
  if (!metin) log(`Polis Akademisi: duyuru metni ayrıştırılamadı, yalnızca başlık kaydediliyor (${d.baslik.slice(0, 60)})`);

  const adaylar: EkAdayi[] = baglantilar.map((b) => ({ url: b.url, ad: b.ad }));
  // ekAdresi keeps files only: the application site (ais.pa.edu.tr) and page links drop out here
  const ekler = adaylar.length ? await ekleriOku(adaylar, { etiket: "Polis Akademisi", log, taban: SITE }) : { bolumler: [], kayit: [], ozetSatiri: "" };

  const yayin = d.tarih?.toISOString();
  const sonBasvuru = sonBasvuruBul(metin, yayin) ?? ekler.bolumler.map((b) => sonBasvuruBul(b.metin, yayin)).find(Boolean) ?? null;
  const satirlar = [ACIKLAMA_BASI];
  if (metin) satirlar.push("", metin);
  const sayfaLinkleri = baglantilar.filter((b) => /^https?:/i.test(b.url) && !/\.(pdf|docx?|xlsx?|rtf|odt|ods)$/i.test(b.url));
  if (sayfaLinkleri.length) satirlar.push("", "Bağlantılar:", ...sayfaLinkleri.map((b) => `- ${b.ad || b.url}: ${b.url}`));

  return {
    kaynak: "pomem",
    kaynakId: d.seo,
    baslik: d.baslik,
    sirket: "Polis Akademisi Başkanlığı",
    // Nationwide intake; empty means "unknown", so the city filter does not drop it
    sehir: undefined,
    aciklama: aciklamaKur([{ metin: satirlar.join("\n"), oncelik: 10, tavan: EK_TAVANI.ilan }, ...ekler.bolumler], ekler.ozetSatiri),
    url,
    yayinTarihi: yayin,
    ...(sonBasvuru ? { sonBasvuru } : {}),
    ham: { seo: d.seo, detay: Boolean(metin), ekler: ekler.kayit, ekSurumu: 4, ...(sonBasvuru ? { sonBasvuruKaynagi: "metin" } : {}) },
  };
}

export interface PomemSecenekleri {
  bilinenKimlikler?: Set<string>;
  /** Announcements older than this many days are ignored (the window is about three weeks) */
  gunSiniri?: number;
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (m: string) => void;
}

export async function pomemTara(secenekler: PomemSecenekleri = {}): Promise<{ ilanlar: HamIlan[]; gorulen: number }> {
  const { bilinenKimlikler = new Set<string>(), gunSiniri = 45 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});

  const liste = pomemListesi(await (await getir(LISTE)).text());
  if (!liste.length) throw new Error("duyuru listesi boş (servis değişmiş olabilir)");

  const esik = bugun.getTime() - gunSiniri * 86_400_000;
  // A row whose date could not be read is kept: better one stale notice than a missed intake
  const uygun = liste.filter((d) => pomemAlimiMi(d.baslik) && (!d.tarih || d.tarih.getTime() >= esik));

  const ilanlar: HamIlan[] = [];
  let atlanan = 0;
  for (const d of uygun) {
    if (bilinenKimlikler.has(d.seo)) continue;
    let govde: string;
    try {
      await nazikBekle();
      govde = await (await getir(DETAY(d.seo))).text();
    } catch (e) {
      // Skip instead of saving a body-less record: once the slug is stored it is never
      // fetched again. The row stays in the window; the next run retries.
      log(`Polis Akademisi: duyuru okunamadı, sonraki taramada yeniden denenecek (${d.baslik.slice(0, 60)}): ${(e as Error).message}`);
      atlanan++;
      continue;
    }
    ilanlar.push(await pomemIlani(d, govde, log));
  }
  log(`Polis Akademisi: ${liste.length} duyuru, ${uygun.length} POMEM alım duyurusu (son ${gunSiniri} gün), ${ilanlar.length} yeni${atlanan ? `, ${atlanan} okunamadı` : ""}`);
  // gorulen is the whole list, not the matches: matches are 0 most of the year,
  // and a non-zero count is what shows the endpoint still parses
  return { ilanlar, gorulen: liste.length };
}

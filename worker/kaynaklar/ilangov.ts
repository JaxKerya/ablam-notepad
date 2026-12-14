// ilan.gov.tr toplayıcı — Basın İlan Kurumu'nun resmî portalı.
//
// Kamu personel alımları (DPB, YÖK, belediyeler, bakanlıklar) burada tek
// yerde ve Resmî Gazete ile aynı gün yayınlanıyor. Kariyer Kapısı ve
// memurlar.net aynı havuzdan besleniyor; onları ayrıca taramaya gerek yok.
//
// Sayfa Angular; listeyi ve ilan metnini kendi JSON servisinden alıyor:
//   POST /api/api/services/app/Ad/AdsByFilter   liste + şehir sayaçları
//   GET  /api/api/services/app/AdDetail/GetAdDetail?id=…   ilan metni (HTML)
// Since 24.09.2026 that service answers only the site's own pages (HTTP 403 to a
// plain client), so the adapter opens the public pages in a real browser, the way
// iskur.ts does, and reads the answers the page itself receives. No headers are
// forged and nothing is solved or bypassed; robots.txt allows everything but
// /tebligat. One page view per list page and per new ad, with a polite pause.
// Filtre anahtarları sayfa adresinde: ats=5 personel alımı, aci=şehir kimliği,
// currentPage=sayfa. Şehir kimliği sabit değil, ilk cevabın cityCounts alanından
// ada bakarak bulunuyor; aci tek değer işlediği için şehir başına ayrı gezilir.
//
// Arama terimi kullanılmıyor: kamu ilanı zaten az (Ankara'da ~25 aktif),
// "sözleşmeli personel alım ilanı" başlığından ne aradığı anlaşılmıyor,
// hangisinin uyduğuna model karar veriyor. Yalnızca yeni ilanın metni çekilir.
//
// Attachments: GetAdDetail.files[] (medya.ilan.gov.tr/IlanEki/…, e.g. İçişleri's
// DOCX with every position table) and file links inside the content HTML are read
// with ekleriOku; plain getir works on medya.ilan.gov.tr. Links are never taken
// from the page DOM, which is full of site-wide banners and share links.

import type { HamIlan } from "../../lib/kariyer";
import { sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import type { Page } from "playwright-core";
import { EK_ONCELIGI, EK_TAVANI, aciklamaKur, ekAdresi, ekleriOku, ekSinifi, kisiselListeMi, type Bolum, type EkAdayi } from "./ekler";
import { gomuluBelgeAdresleri, metneCevir, nazikBekle, varliklariCoz } from "./http";
import { tarayiciAc } from "./iskur";
import { sonBasvuruBul as metindenSonBasvuru } from "./tarih";
import { dahaGecTarih } from "../takip";
import {
  kurumAnahtari,
  metinHedefi,
  metinTarihleri,
  takipHedefi,
  takipTuru,
  tamIptalMi,
  yalinDuyuruMu,
  type KayitliIlan,
  type TakipBaglantisi,
} from "./takip";

const SITE = "https://www.ilan.gov.tr";
const PERSONEL_ALIMI = 5;
const SAYFA_SINIRI = 20; // the site's own pages carry 12 ads each; ~120 ads without a city filter

/**
 * Başlığından işe yaramadığı belli olanlar: modele gitmesin, para gitmesin.
 * sadelestir ile bakılıyor — "İ" harfi JS regex'inin /i bayrağıyla eşleşmiyor.
 */
/** Non-academic posts named next to academic ones in a mixed university call */
const DIGER_KADRO =
  /sozlesmeli|\bmemur|\bisci|idari|destek personel|\b4 ?[bd]\b|teknisyen|tekniker|hemsire|saglik personel|guvenlik|koruma|buro|sekreter|sofor|temizlik/;
/** A notice about an earlier ad; never stored itself, but linked to the stored ad (worker/takip.ts) */
const duyuruMu = (baslik: string) => /\b(iptal|duzeltme) ilan/.test(sadelestir(baslik));
const gereksizMi = (baslik: string) => {
  const s = sadelestir(baslik);
  if (duyuruMu(baslik)) return true;
  // Academic titles only when nothing else is called: "Öğretim Görevlisi ve Sözleşmeli Personel
  // Alım İlanı" also holds idari posts, which lib/kariyer.ts duyuruEngeli lets through on purpose
  return /ogretim (uyesi|elemani|gorevlisi)|arastirma gorevlisi|akademik personel/.test(s) && !DIGER_KADRO.test(s);
};

/** Notices whose page was read and matched no stored ad; not read again while the worker runs */
const metniDenenen = new Set<string>();
/** Notice pages read per run only to find the ad a bare-titled notice refers to */
const METIN_SINIRI = 3;

export interface IlangovSecenekleri {
  /** Profildeki şehirler; boşsa bütün iller */
  sehirler?: string[];
  bilinenKimlikler: Set<string>;
  /** Stored open ads, for linking later correction/cancellation notices to them */
  kayitlilar?: KayitliIlan[];
  /** Notices already linked to any stored ad of the source; never linked again */
  bagliDuyurular?: ReadonlySet<string>;
  detaySiniri?: number;
  /** Notice details read per run for stored ads */
  takipSiniri?: number;
  log?: (mesaj: string) => void;
}

interface ListeKaydi {
  id: string;
  title: string;
  advertiserName: string;
  addressCityName: string | null;
  publishStartDate: string | null;
  urlStr: string;
}

interface ListeCevabi {
  result: {
    ads: ListeKaydi[];
    cityCounts: { id: number; key: string; count: number }[] | null;
    numFound: number;
  };
}

const YANIT_SURESI = 45_000;

/** Opens a public page and returns the JSON its own script receives from `servis`. */
async function sayfaVerisi<T>(sayfa: Page, adres: string, servis: string): Promise<T> {
  const [yanit] = await Promise.all([
    sayfa.waitForResponse((r) => r.url().includes(servis) && r.request().method() !== "OPTIONS", { timeout: YANIT_SURESI }),
    sayfa.goto(adres, { waitUntil: "domcontentloaded", timeout: YANIT_SURESI }),
  ]);
  if (!yanit.ok()) throw new Error(`HTTP ${yanit.status()} — ${servis}`);
  return (await yanit.json()) as T;
}

async function listeAl(tarayiciSayfasi: Page, sayfa: number, sehirKimligi: number | null): Promise<ListeCevabi["result"]> {
  const sorgu = new URLSearchParams({ ats: String(PERSONEL_ALIMI), currentPage: String(sayfa) });
  if (sehirKimligi) sorgu.set("aci", String(sehirKimligi));
  const veri = await sayfaVerisi<ListeCevabi>(tarayiciSayfasi, `${SITE}/ilan/tum-ilanlar/personel-alimi?${sorgu}`, "/Ad/AdsByFilter");
  if (!veri?.result || !Array.isArray(veri.result.ads)) {
    throw new Error("liste cevabı beklenen biçimde değil (site değişmiş olabilir)");
  }
  return veri.result;
}

/** Şehir adları -> ilan.gov.tr kimlikleri. Sayaçlarda olmayan şehirde aktif ilan yok demek, atlanır. */
function sehirKimlikleriBul(sayaclar: ListeCevabi["result"]["cityCounts"], sehirler: string[]): number[] {
  return sehirler
    .map((s) => sayaclar?.find((c) => sadelestir(c.key) === sadelestir(s))?.id)
    .filter((id): id is number => typeof id === "number");
}

interface DetayDosyasi {
  id?: unknown;
  fileLink?: string | null;
  fileType?: number | null;
  displayName?: string | null;
}

interface DetayCevabi {
  result?: {
    content?: string | null;
    files?: DetayDosyasi[] | null;
    adTypeFilters?: Record<string, unknown>[] | null;
    adNo?: string | null;
    adSourceCode?: string | null;
    isNotFound?: boolean | null;
  } | null;
}

interface Detay {
  aciklama?: string;
  sonBasvuru?: string;
  /** Detail fields kept in ham so attachments can be re-read later */
  ham: Record<string, unknown>;
}

const MEDYA = "https://medya.ilan.gov.tr/";
/**
 * Official public hosts besides resmigazete.gov.tr whose document links in the content
 * are taken (the same list as Kariyer Kapısı's RESMI_ALAN): universities, municipalities,
 * schools, the armed forces and the police publish their files on their own domains
 */
const RESMI_ALAN = /\.(gov|edu|bel|k12|tsk|pol)\.tr$/;

/**
 * Follow-up notices (results, candidate lists) carry other people's names in their
 * files; those files are only counted, never downloaded. "sözlü sınav ile alım"
 * is an intake, so the exam words alone do not make a follow-up.
 */
const takipMi = (baslik: string) =>
  kisiselListeMi(baslik) || (/sonuc/.test(sadelestir(baslik)) && !sonucaGoreAlimMi(baslik));

const dosyaAdiCoz = (url: URL) => {
  const son = url.pathname.split("/").pop() ?? "";
  try {
    return decodeURIComponent(son);
  } catch {
    return son;
  }
};

/**
 * Attachment links: files[] first (specific to the ad), then file links inside the raw
 * content HTML. The Resmî Gazete PDF is read whatever the page length (before
 * 12.12.2026 only under a 1,500-character page): a page often abridges the RG text.
 * Every document link to another official host counts (before 12.12.2026 only files
 * whose name matched a word list: "Duyuru Metni", "Sınav Kılavuzu", "Unvanlar.xlsx"
 * were dropped without a trace), except personal-data lists, which are never taken.
 * ekleriOku orders them by class; how many is left to its per-ad safety ceiling.
 */
function ekAdaylari(files: DetayDosyasi[], html: string, takip: boolean, adNo: string): EkAdayi[] {
  const adaylar: EkAdayi[] = [];
  for (const f of files) {
    if (!f.fileLink || !f.displayName) continue;
    const kok = f.displayName.replace(/\.[a-z0-9]{2,5}$/i, "");
    // The site names uploads with a hex id; such a file is the announcement itself (İçişleri 2299814)
    const anlamsiz = /^[0-9a-f]{16,}$/i.test(kok);
    adaylar.push({
      url: MEDYA + f.fileLink + f.displayName,
      ad: anlamsiz ? `İlan metni${adNo ? ` (${adNo})` : ""}` : kok,
      ...(anlamsiz ? { sinif: "ilan" as const } : {}),
    });
  }
  // Links, then documents embedded in the content (<iframe>/<embed>/<object>), under one rule
  const baglantilar: { adres: string; ad: string }[] = [
    ...[...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({
      adres: m[1],
      ad: varliklariCoz(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim(),
    })),
    ...gomuluBelgeAdresleri(html, SITE).map((adres) => ({ adres, ad: "" })),
  ];
  for (const { adres, ad: baglantiAdi } of baglantilar) {
    const url = ekAdresi(adres);
    if (!url) continue;
    const ad = baglantiAdi || dosyaAdiCoz(url);
    const host = url.hostname.toLowerCase();
    if (host === "medya.ilan.gov.tr") {
      adaylar.push({ url: url.href, ad });
    } else if (/(^|\.)resmigazete\.gov\.tr$/.test(host)) {
      if (/\.pdf$/i.test(url.pathname)) adaylar.push({ url: url.href, ad });
    } else if (RESMI_ALAN.test(host)) {
      // Personal-data lists (results, candidates) are never taken: not even their address
      if (ekSinifi(`${ad} ${dosyaAdiCoz(url)}`) !== "kisisel") adaylar.push({ url: url.href, ad });
    }
  }
  return takip ? adaylar.map((a) => ({ ...a, sinif: "kisisel" as const })) : adaylar;
}

/** "Son başvuru Tarihi" from adTypeFilters (dd.MM.yyyy) -> end of that day in Turkey (UTC+3) */
function filtredenSonBasvuru(filtreler: Record<string, unknown>[], log: (m: string) => void, id: string): string | undefined {
  for (const f of filtreler) {
    const degerler = Object.values(f ?? {}).filter((v): v is string => typeof v === "string");
    if (!degerler.some((v) => /son basvuru/.test(sadelestir(v)))) continue;
    const m = degerler.map((v) => v.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/)).find(Boolean);
    if (m) {
      const [g, a, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const t = new Date(Date.UTC(y, a - 1, g, 20, 59));
      if (t.getUTCDate() === g && t.getUTCMonth() === a - 1) return t.toISOString();
    }
    log(`ilan.gov.tr: son başvuru tarihi okunamadı (${id}): ${degerler.join(" / ").slice(0, 80)}`);
    return undefined;
  }
  return undefined;
}

/** "2026-12-19" -> end of that day in Turkey (UTC+3), the form filtredenSonBasvuru gives */
const gunSonu = (gun: string) => `${gun}T20:59:00.000Z`;

async function detayAl(tarayiciSayfasi: Page, k: ListeKaydi, log: (m: string) => void): Promise<Detay> {
  const veri = await sayfaVerisi<DetayCevabi>(tarayiciSayfasi, `${SITE}${k.urlStr}`, "/AdDetail/GetAdDetail");
  const r = veri?.result ?? {};
  const id = String(k.id);
  const files = Array.isArray(r.files) ? r.files : [];
  const adTypeFilters = Array.isArray(r.adTypeFilters) ? r.adTypeFilters : [];
  const detayHam = { adNo: r.adNo ?? null, adSourceCode: r.adSourceCode ?? null, files, adTypeFilters };
  if (r.isNotFound) {
    log(`ilan.gov.tr: ilan kaldırılmış (${id})`);
    return { ham: detayHam };
  }

  const html = r.content ?? "";
  const takip = takipMi(k.title);
  const adaylar = ekAdaylari(files, html, takip, r.adNo ?? "");
  // An embedded document taken as an attachment needs no "not read" line in the page text
  const gomuluHepsi = gomuluBelgeAdresleri(html, SITE).every((u) => adaylar.some((a) => a.url === u));
  const icerik = html ? metneCevir(html, { gomuluBelgeNotu: !gomuluHepsi }) : "";
  // File, scan and time limits: ekleriOku's defaults (safety ceilings, not content rules)
  const ekler = await ekleriOku(adaylar, { etiket: `ilan.gov.tr ${id}`, log });
  // The page text is the announcement itself; a files[] DOCX holding it plus the tables
  // replaces it in aciklamaKur. Kept whole: the class cap is the safety ceiling, no shrink floor
  const bolumler: Bolum[] = [{ metin: icerik, oncelik: EK_ONCELIGI.ilan, tavan: EK_TAVANI.ilan }, ...ekler.bolumler];
  const aciklama = aciklamaKur(bolumler, ekler.ozetSatiri);
  // Most ads have no structured deadline (67 of 95 open, 12.12.2026); then the page text,
  // else the announcement file, is read for it. A follow-up notice has no window of its own.
  let sonBasvuru = filtredenSonBasvuru(adTypeFilters, log, id);
  let sonBasvuruKaynagi: string | undefined = sonBasvuru ? "filtre" : undefined;
  if (!sonBasvuru && !takip) {
    const yayin = k.publishStartDate ?? undefined;
    const gun =
      metindenSonBasvuru(icerik, yayin) ??
      ekler.bolumler.map((b) => metindenSonBasvuru(b.metin, yayin)).find(Boolean) ??
      null;
    if (gun) {
      sonBasvuru = gunSonu(gun);
      sonBasvuruKaynagi = "metin";
    }
  }
  return {
    aciklama: aciklama || undefined,
    sonBasvuru,
    ham: { ...detayHam, ekler: ekler.kayit, ekSurumu: 4, ...(sonBasvuruKaynagi ? { sonBasvuruKaynagi } : {}) },
  };
}

export async function ilangovTara(secenekler: IlangovSecenekleri) {
  const { sehirler = [], bilinenKimlikler, detaySiniri = 80, takipSiniri = 5 } = secenekler;
  const log = secenekler.log ?? (() => {});
  const kayitlilar = (secenekler.kayitlilar ?? []).filter((a) => bilinenKimlikler.has(a.kaynakId));

  const tarayici = await tarayiciAc();
  try {
    const sayfa = await (await tarayici.newContext({ locale: "tr-TR" })).newPage();
    return await tara(sayfa, sehirler, bilinenKimlikler, detaySiniri, log, kayitlilar, takipSiniri, secenekler.bagliDuyurular);
  } finally {
    await tarayici.close().catch(() => {});
  }
}

async function tara(
  tarayiciSayfasi: Page,
  sehirler: string[],
  bilinenKimlikler: Set<string>,
  detaySiniri: number,
  log: (mesaj: string) => void,
  kayitlilar: KayitliIlan[] = [],
  takipSiniri = 5,
  bagliDuyurular: ReadonlySet<string> = new Set()
) {
  // İlk sayfa filtresiz: hem şehir kimliklerini verir hem şehir yoksa 1. sayfadır
  const ilk = await listeAl(tarayiciSayfasi, 1, null);
  let sehirKimlikleri: (number | null)[] = [null];
  if (sehirler.length) {
    sehirKimlikleri = sehirKimlikleriBul(ilk.cityCounts, sehirler);
    if (!sehirKimlikleri.length) {
      log(`ilan.gov.tr: ${sehirler.join(", ")} için aktif personel ilanı yok`);
      return { ilanlar: [] as HamIlan[], gorulen: 0, takipler: [] as TakipBaglantisi[] };
    }
  }

  const kayitlar = new Map<string, ListeKaydi>();
  for (const kimlik of sehirKimlikleri) {
    for (let sayfa = 1; sayfa <= SAYFA_SINIRI; sayfa++) {
      const sonuc = sayfa === 1 && kimlik === null ? ilk : await listeAl(tarayiciSayfasi, sayfa, kimlik);
      for (const k of sonuc.ads) kayitlar.set(String(k.id), k);
      // Page size is the site's choice, so stop on an empty page or once the last page is read
      if (!sonuc.ads.length || sayfa * sonuc.ads.length >= sonuc.numFound) break;
      await nazikBekle();
    }
  }

  const ilanlar: HamIlan[] = [];
  let atlanan = 0;
  for (const k of kayitlar.values()) {
    if (bilinenKimlikler.has(String(k.id))) continue;
    // A bare extension/correction notice ("Süre Uzatımı İlanı ( İçişleri Bakanlığı )") names
    // no position: it is only linked to the ad it refers to (below), never stored as one
    if (gereksizMi(k.title) || yalinDuyuruMu(k.title, k.advertiserName ?? "")) {
      atlanan++;
      continue;
    }
    if (ilanlar.length >= detaySiniri) break;

    let detay: Detay | null = null;
    try {
      detay = await detayAl(tarayiciSayfasi, k, log);
    } catch (e) {
      log(`ilan.gov.tr detay okunamadı (${k.id}): ${(e as Error).message}`);
    }
    ilanlar.push({
      kaynak: "ilangov",
      kaynakId: String(k.id),
      baslik: k.title.trim(),
      sirket: k.advertiserName?.trim() || undefined,
      sehir: k.addressCityName?.trim() || undefined,
      aciklama: detay?.aciklama,
      url: `${SITE}${k.urlStr}`,
      yayinTarihi: k.publishStartDate ?? undefined,
      sonBasvuru: detay?.sonBasvuru,
      ham: detay ? { ...k, ...detay.ham } : k,
    });
    await nazikBekle();
  }

  if (atlanan) log(`ilan.gov.tr: ${atlanan} iptal/düzeltme/süre uzatımı duyurusu ya da akademik ilan atlandı`);

  // Correction, extension and cancellation notices of an institution with a stored open
  // ad (same advertiserName, strong title overlap; worker/kaynaklar/takip.ts): the notice's
  // page is read and linked to that ad. "Zeyilname"/"süre uzatımı" titles that name a call
  // are also stored as ads of their own, as before; bare ones are not (yalinDuyuruMu), and
  // their page text names the call by its dates (metinHedefi). A whole cancellation closes
  // the ad only when the titles agree closely; an extension's deadline moves the ad's only
  // when it is later.
  const takipler: TakipBaglantisi[] = [];
  let metinOkunan = 0;
  // Institutions with a listed ad that is not stored yet (held back by detaySiniri or new
  // this run): an extension of it is not given up on while it waits
  const bekleyenKurumlar = new Set(
    [...kayitlar.values()].filter((k) => !bilinenKimlikler.has(String(k.id)) && !gereksizMi(k.title)).map((k) => kurumAnahtari(k.advertiserName ?? ""))
  );
  for (const k of kayitlilar.length ? kayitlar.values() : []) {
    if (takipler.length >= takipSiniri) break;
    const s = sadelestir(k.title);
    const tur = takipTuru(k.title);
    // Every title the loop above skips as a bare notice is a candidate here
    if (!tur || !(duyuruMu(k.title) || yalinDuyuruMu(k.title, k.advertiserName ?? "") || /zeyilname|suresi? uzatim|uzatma ilan/.test(s)) || takipMi(k.title)) continue;
    const id = String(k.id);
    if (bagliDuyurular.has(id)) continue;
    const adaylar = kayitlilar.filter((a) => a.kaynakId !== id);
    const kurum = k.advertiserName ?? "";
    let eslesme = takipHedefi({ kurum, baslik: k.title, tarih: k.publishStartDate, tur }, adaylar);
    let detay: Detay | null = null;
    const detayOku = async () => {
      try {
        await nazikBekle();
        detay = await detayAl(tarayiciSayfasi, k, log);
      } catch (e) {
        log(`ilan.gov.tr duyuru detayı okunamadı (${id}): ${(e as Error).message}`);
      }
    };
    // A bare extension title the institution's several stored ads leave open: its page
    // text names the call by its dates (metinHedefi). At most METIN_SINIRI pages per run;
    // a page that was read is not read again while the worker runs unless the notice was
    // only held back this run.
    let metinOkundu = false;
    if (!eslesme && tur === "uzatma" && yalinDuyuruMu(k.title, kurum) && !metniDenenen.has(id) && metinOkunan < METIN_SINIRI) {
      metinOkunan++;
      await detayOku();
      const metin = (detay as Detay | null)?.aciklama ?? "";
      metinOkundu = Boolean(metin);
      const hedef = metinHedefi({ kurum, metin, tarih: k.publishStartDate, tur }, adaylar);
      if (hedef) eslesme = { hedef, guclu: false };
    }
    // Given up on for the life of the worker: the page was read and nothing can change by
    // the next run
    const birak = (okundu = metinOkundu) => {
      if (okundu && !bekleyenKurumlar.has(kurumAnahtari(kurum))) metniDenenen.add(id);
    };
    if (!eslesme || eslesme.hedef.takip.includes(id)) {
      birak();
      continue;
    }
    const { hedef } = eslesme;
    if (takipler.some((t) => t.hedefKaynakId === hedef.kaynakId)) continue;
    // An expired target already rejected for this notice: its page is not read again
    if (hedef.suresiGecti && metniDenenen.has(id)) continue;
    if (!detay) await detayOku();
    const d = detay as Detay | null;
    // The page's structured deadline field, else the date the text extends the deadline
    // to. Not a deadline found in the text by sonBasvuruBul: in a notice that is usually
    // the old one ("11.12.2026 olarak ilan edilen … 18.12.2026 tarihine kadar uzatılmıştır")
    const alanSon = d?.ham.sonBasvuruKaynagi === "filtre" ? d.sonBasvuru : undefined;
    const yeniSon = tur === "uzatma" ? (alanSon ?? metinTarihleri(d?.aciklama ?? "").uzatma) : undefined;
    // An expired ad is linked only when the notice moves its deadline later
    if (hedef.suresiGecti && !dahaGecTarih(hedef.sonBasvuru, yeniSon)) {
      birak(Boolean(d?.aciklama));
      continue;
    }
    takipler.push({
      hedefKaynakId: hedef.kaynakId,
      duyuruKimligi: id,
      baslik: k.title.trim(),
      tur,
      tamIptal: eslesme.guclu && tamIptalMi(k.title),
      metin: d?.aciklama ?? "",
      ...(k.publishStartDate ? { tarih: k.publishStartDate.slice(0, 10) } : {}),
      ...(yeniSon ? { sonBasvuru: yeniSon } : {}),
    });
  }
  return { ilanlar, gorulen: kayitlar.size, takipler };
}

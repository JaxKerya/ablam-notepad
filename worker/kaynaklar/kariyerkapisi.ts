// Kariyer Kapısı toplayıcı — kariyerkapisi.gov.tr (Cumhurbaşkanlığı İnsan Kaynakları Ofisi).
//
// Kamu kurumlarının başvurusunu bu platformdan aldığı ilanlar. Havuz küçük
// (ülke geneli ~25 aktif) ama ilan.gov.tr'den daha yapılı: her ilan POZİSYON
// POZİSYON geliyor — unvan, KPSS puan türü ve mezuniyet şartı, il başına
// kontenjan, değerlendirme aşamaları. "Önlisans KPSS ile büro personeli,
// Ankara" sorusunun cevabı burada metnin içinde değil, alanlarda.
//
// Sayfanın arkasındaki API herkese açık, anahtar yok (kaynak: sitenin kendi
// JS'i, js/Index/Main.js ve js/IlanDetay/IlanDetayV1.js):
//   POST api/ilan/SearchIlanPublic            {Il, IlanTuru, SearchText}
//   POST api/ilan/GetIlanPreviewPublic        {ilanGuid}   ilan metni (BBCode)
//   POST api/altilan/GetAltIlanInfoByIlanIdPublic {ilanGuid} pozisyonlar
// Il filtresi işe yaramıyor (Ankara=66 ile 0 döndü; şehir ilanda değil
// kontenjanda). Bütün ilan çekilip pozisyonların kontenjan illerine göre
// eleniyor. Eski alan adı (cbiko.gov.tr) artık çözülmüyor; doğrusu bu.
//
// Attachments: there is no file field. Position tables, requirement tables and
// forms are only BBCode links inside the preview and position texts:
// [url=https://kariyerkapisi.gov.tr/Ups/Evraklar/…pdf]tıklayınız[/url]. They are
// taken out before bbcodeTemizle strips the tags and read with ekleriOku.
//
// External-link ads (ilanTipi 2) carry no text on the platform: since 13.12.2026 the page
// at basvuruLinki is opened when it is on an official public host (kurumsayfasi.ts), its
// text becomes the ad text and its documents go to ekleriOku with the platform's own.
// At most DIS_SAYFA_SINIRI such pages per run; an ad whose page was not read is stored
// with the KURUM_SITESI_NOTU line ("… okunamadı"), counts as partial and is read again
// by the daily re-read (worker/yenidenoku.ts).

import type { HamIlan } from "../../lib/kariyer";
import { KURUM_SITESI_NOTU, sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import { ILAN_MODEL_SINIRI } from "../../lib/kariyer-prompts";
import { aciklamaKur, ekAdresi, ekleriOku, kisiselListeMi, type Bolum, type EkAdayi, type EkKaydi } from "./ekler";
import { getir, nazikBekle } from "./http";
import { EK_UZANTISI, kurumSayfasiOku, RESMI_ALAN, resmiAdres, resmiIndir } from "./kurumsayfasi";

const API = "https://api.kariyerkapisi.gov.tr/api";
const SITE = "https://kariyerkapisi.gov.tr";

export interface KariyerKapisiSecenekleri {
  /** Profildeki şehirler; boşsa her il */
  sehirler?: string[];
  bilinenKimlikler: Set<string>;
  detaySiniri?: number;
  log?: (mesaj: string) => void;
}

interface ListeIlani {
  guid: string;
  kurumAdi: string;
  birimAdi: string | null;
  ilanBaslik: string;
  /** 1 = başvuru platformda (IlanDetay), 2 = dış bağlantı (basvuruLinki) */
  ilanTipi: number;
  ilanTuru: string;
  sonDurumu: string;
  basTarih: string | null;
  bitTarih: string | null;
  basvuruLinki: string;
}

interface Pozisyon {
  ilanBaslik: string;
  ilanMetni: string;
  unvan: string;
  hizmetSinifi: string | null;
  kadroDerecesi: string | null;
  kontenjanList: { il: string; kontenjan: number }[] | null;
  degerlemeAsamaList: { asamaAdi: string }[] | null;
}

async function post<T>(yol: string, govde: unknown): Promise<T> {
  const cevap = await getir(`${API}/${yol}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(govde),
  });
  if (cevap.status === 204) return null as T;
  return (await cevap.json()) as T;
}

/** İlan metni BBCode'la geliyor: [justify][size=14pt]…[/size]. Etiketleri at, boşlukları topla. */
export function bbcodeTemizle(metin: string): string {
  return metin
    .replace(/\[\/?[a-z]+(=[^\]]*)?\]/gi, "")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BBCODE_BAGLANTI = /\[url(?:=["']?([^\]"']+)["']?)?\]([\s\S]*?)\[\/url\]/gi;
/** Link texts that say nothing about the file ("tıklayınız.", a bare address) */
const ANLAMSIZ_BAGLANTI = /^(https?:|www\.)|t[ıi]kla|^(indir|ek|dosya|link|ba[gğ]lant[ıi]|buraya)\.?$/i;

/** Attachment worth fetching: a file under kariyerkapisi.gov.tr/Ups/, or a document/spreadsheet on an official public host */
function ekMi(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if ((host === "kariyerkapisi.gov.tr" || host.endsWith(".kariyerkapisi.gov.tr")) && /^\/ups\//i.test(url.pathname)) return true;
  return RESMI_ALAN.test(host) && EK_UZANTISI.test(url.pathname);
}

function dosyaAdi(url: URL): string {
  const son = url.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(son).replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  } catch {
    return son;
  }
}

/**
 * Takes the attachment links out of a BBCode text and leaves "[Ek: <name>]" where
 * each was, so the model sees what "tıklayınız" pointed to. Other links (institution
 * home pages, e-Devlet) stay for bbcodeTemizle, which keeps only their text.
 * Adds new attachments to `ekler` (keyed by address: one link repeats up to 7 times).
 */
export function bbcodeEkleri(metin: string, ekler: Map<string, EkAdayi>, adsiz = false): string {
  return metin.replace(BBCODE_BAGLANTI, (tamami, adres: string | undefined, yazi: string, konum: number) => {
    const url = ekAdresi((adres ?? yazi).trim(), SITE, true);
    if (!url || !ekMi(url)) return tamami;
    const baglantiYazisi = bbcodeTemizle(yazi).replace(/\s+/g, " ").trim();
    // "5" (Ankara KA's Tablo 5 link) says as little as "tıklayınız"
    const anlamsiz = (baglantiYazisi.match(/\p{L}/gu) ?? []).length < 3 || ANLAMSIZ_BAGLANTI.test(baglantiYazisi);
    const ad = anlamsiz ? dosyaAdi(url) : baglantiYazisi;
    if (!ekler.has(url.href)) {
      // The words before the link usually name the file ("Tablo 2 … Bölümler [url]tıklayınız[/url]")
      const baglam = bbcodeTemizle(metin.slice(Math.max(0, konum - 300), konum)).replace(/\s+/g, " ").slice(-80);
      ekler.set(url.href, { url: url.href, ad, baglam });
    }
    // Follow-up notices: the file names are not repeated in the text either
    return adsiz ? "[Ek]" : `[Ek: ${ad}]`;
  });
}

/**
 * Result, oral-exam and invitation notices list candidates by name; their files are
 * never downloaded. A bare "duyuru" is not enough: live intakes are titled "…GİRİŞ
 * SINAVI DUYURUSU" (SGK, Kültür ve Turizm, 10.12.2026). A missing deadline is not a
 * sign either: SPK's open intake had none (10.12.2026); the title decides.
 */
function takipDuyurusuMu(i: ListeIlani): boolean {
  const s = sadelestir(i.ilanBaslik);
  // Exam words alone describe an intake ("Sözlü Sınavla … Alımı"); only result and
  // call-up words, or the shared candidate-list names, make a follow-up
  // "KPSS Sonuçlarına Göre … Alımı" names its ranking basis, not a result (lib/kariyer.ts sonucaGoreAlimMi)
  if ((/sonuc|davet|cagrilan/.test(s) && !sonucaGoreAlimMi(i.ilanBaslik)) || kisiselListeMi(i.ilanBaslik)) return true;
  return /duyuru/.test(s) && !/alim|ilani|giris sinavi|yarisma sinav/.test(s);
}

/** Pozisyonun kontenjan illerinden profildeki bir şehre uyanı; uyan yoksa null */
function uyanSehir(p: Pozisyon, sehirler: string[]): string | null {
  const iller = (p.kontenjanList ?? []).map((k) => k.il).filter(Boolean);
  if (!sehirler.length) return iller[0] ?? null;
  const istenen = sehirler.map(sadelestir);
  return iller.find((il) => istenen.includes(sadelestir(il))) ?? null;
}

/**
 * Failed detail requests per ad, counted across the runs of this process (the worker runs
 * hourly in one process with --dongu). An ad whose preview or position request fails is
 * not stored: unknown, it is requested again on the next run. Only after this many runs in
 * a row is it stored as it is, flagged ham.detayEksik, so it is scored and the daily
 * re-read (worker/yenidenoku.ts metniEksikMi) keeps trying, instead of the ad staying
 * invisible while one request keeps failing.
 */
const detayHatalari = new Map<string, number>();
const DETAY_ERTELEME = 3;
/** Visible to the scorer: lib/kariyer.ts EKSIK_NOTU ("okunamadı") counts the text as partial */
const detayEksikNotu = (eksik: string) =>
  `[İlanın ${eksik} okunamadı (Kariyer Kapısı isteği hata verdi); kontenjan ve pozisyon şartları eksik olabilir. Koşullar ilanın aslından doğrulanmalı.]`;

const pozisyonAdi = (p: Pozisyon) => (p.unvan || p.ilanBaslik || "Pozisyon").trim();

/**
 * Institution pages opened per run for external-link ads (ilanTipi 2). Each is one GET
 * (plus its documents); the pool holds about 25 open ads, so a handful a run is plenty.
 * Further external-link ads are left out unread (not stored) and come again next run.
 */
const DIS_SAYFA_SINIRI = 5;
/**
 * Documents per ad read from an institution's page, and Claude scan transcriptions among
 * them: far above a real announcement page (MSB: one guide), far below ekleriOku's general
 * ceilings (40 files, 20 scans), because a page that also lists other calls' files must not
 * cost this ad dozens of downloads and paid scans. Safety ceilings, logged when hit.
 */
const DIS_SAYFA_EN_COK_DOSYA = 10;
const DIS_SAYFA_EN_COK_TARAMA = 3;

/** What became of an external-link ad's institution page (stored as ham.disSayfa) */
type DisSayfa =
  | { durum: "okundu"; adres?: string; karakter: number }
  | { durum: "okunamadi"; neden: string }
  /** Not an official public host: never opened, a retry would change nothing */
  | { durum: "resmiDegil" }
  /** Results/follow-up notice: its page may list candidates, it is not opened */
  | { durum: "takip" };

/**
 * Ad text when nothing of the institution's page was read. Starts with KURUM_SITESI_NOTU
 * (lib/kariyer.ts metniOkunmadiMi, METINSIZ_KOSULU) and says "okunamadı"/"okunmadı", so
 * lib/kariyer.ts metinEksikMi and worker/yenidenoku.ts metniEksikMi count it as partial.
 */
function kurumSitesiNotu(link: string, d: DisSayfa): string {
  const neden =
    d.durum === "resmiDegil"
      ? "adres resmî kamu alan adı olmadığı için açılmadı, metni okunmadı"
      : d.durum === "takip"
        ? "sonuç/takip duyurusu olduğu için sayfası okunmadı"
        : d.durum === "okunamadi"
          ? `sayfa okunamadı: ${d.neden}`
          : "sayfada ve eklerinde ilan metni okunamadı";
  return `${KURUM_SITESI_NOTU} ${link} [${neden}; koşullar ilanın aslından doğrulanmalı.]`;
}

/** Marks a post whose quota provinces are all outside her cities */
const IL_DISI = " (il dışı)";

/**
 * The position's fields: title, service class, quota per province, stages. Every
 * province's quota is listed (12.12.2026: no summary of 81-province posts any more,
 * the scorer sees each one); with more than 10 provinces the total comes first and
 * the profile's provinces lead the list, followed by all the others.
 */
function pozisyonBasligi(p: Pozisyon, sehirler: string[], ilDisi: boolean): string {
  const liste = (p.kontenjanList ?? []).filter((k) => k.il);
  const yaz = (k: { il: string; kontenjan: number }) => `${k.il} ${k.kontenjan}`;
  let kontenjan = liste.map(yaz).join(", ");
  if (liste.length > 10) {
    const istenen = sehirler.map(sadelestir);
    const uyan = liste.filter((k) => istenen.includes(sadelestir(k.il)));
    const diger = liste.filter((k) => !uyan.includes(k));
    const toplam = liste.reduce((t, k) => t + (Number(k.kontenjan) || 0), 0);
    kontenjan = `${liste.length} ilde toplam ${toplam} kişi: ${[...uyan, ...diger].map(yaz).join(", ")}`;
  }
  const asamalar = (p.degerlemeAsamaList ?? []).map((a) => a.asamaAdi).filter(Boolean).join(" → ");
  return [
    `### ${pozisyonAdi(p)}${ilDisi ? IL_DISI : ""}`,
    p.hizmetSinifi ? `Hizmet sınıfı: ${p.hizmetSinifi}` : "",
    kontenjan ? `Kontenjan: ${kontenjan}` : "",
    asamalar ? `Değerlendirme: ${asamalar}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Folded line for comparison: case, Turkish letters, punctuation and spacing do not count */
const satirAnahtari = (s: string) => sadelestir(s);
/**
 * A preview line this long that is also in a position text is a repeated paragraph.
 * Shorter lines are always kept, repeated or not: a deadline, "KPSS P93" or a heading
 * costs nothing and gives the paragraphs around it their sense.
 */
const TEKRAR_SATIRI = 40;

/**
 * The preview repeats each position's requirement paragraphs ("Mühendis (Harita)
 * Pozisyonu İçin: … KPSSP3 …"), which are already in the position texts. Only those
 * repeated lines are dropped (after folding); every line found nowhere else stays,
 * short ones included. Before 12.12.2026 the whole preview went when under 300
 * characters of long lines were left, taking unique short lines (a deadline, a score
 * type) with it.
 */
function genelKisim(govde: string, pozisyonGovdeleri: string[]): string {
  const ortak = new Set(
    pozisyonGovdeleri.flatMap((g) => g.split("\n").map(satirAnahtari)).filter((s) => s.length >= TEKRAR_SATIRI)
  );
  if (!ortak.size) return govde;
  const kalan = govde.split("\n").filter((s) => !ortak.has(satirAnahtari(s)));
  // Nothing but blank lines and "[Ek: …]" placeholders left: the preview was a copy (Sağlık)
  if (!kalan.some((s) => sadelestir(s.replace(/\[Ek(?::[^\]]*)?\]/g, "")))) return "";
  return kalan.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function kariyerKapisiTara(secenekler: KariyerKapisiSecenekleri) {
  const { sehirler = [], bilinenKimlikler, detaySiniri = 30 } = secenekler;
  const log = secenekler.log ?? (() => {});

  const liste = (await post<ListeIlani[]>("ilan/SearchIlanPublic", { Il: "0", IlanTuru: "0", SearchText: "" })) ?? [];
  if (!Array.isArray(liste)) throw new Error("liste cevabı dizi değil (API değişmiş olabilir)");
  const simdi = Date.now();
  // bitTarih carries no time zone and is Turkey time; read as the server's local time (UTC
  // on the VPS) a 17:00 closing counted as open until 20:00. A value that cannot be read
  // now keeps the ad (before 15.12.2026 it dropped it: NaN >= now is false).
  const bitis = (t: string) => {
    const an = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(t) ? t : `${t}+03:00`);
    return Number.isNaN(an) ? new Date(t).getTime() : an;
  };
  const aktif = liste.filter((i) => {
    if (!i.bitTarih) return true;
    const an = bitis(i.bitTarih);
    return Number.isNaN(an) || an >= simdi;
  });

  const ilanlar: HamIlan[] = [];
  let sehirDisi = 0;
  let okunanEk = 0;
  /** Ads left for the next run because a detail request failed */
  let ertelenen = 0;
  /** Ads stored without part of their detail after DETAY_ERTELEME failed runs */
  let eksikKaydedilen = 0;
  /** External-link ads' institution pages: opened this run, not read; ads left for the next run */
  let disSayfaAcilan = 0;
  let disSayfaOkunamayan = 0;
  let disSayfaErtelenen = 0;
  /** The list's deadline for known ads: a later one extends the stored date (worker/takip.ts) */
  const sonGunler: { kaynakId: string; sonBasvuru: string }[] = [];
  for (const i of aktif) {
    if (bilinenKimlikler.has(i.guid)) {
      if (i.bitTarih) sonGunler.push({ kaynakId: i.guid, sonBasvuru: i.bitTarih });
      continue;
    }
    // continue, not break: the known ads further down still report their deadline.
    // Deferred ads count too: while the detail service fails, every unknown ad would
    // otherwise get two requests each run with no cap
    if (ilanlar.length + ertelenen >= detaySiniri) continue;
    // This run's institution pages are used up: unknown, the ad is read next run
    if (i.ilanTipi === 2 && disSayfaAcilan >= DIS_SAYFA_SINIRI) {
      disSayfaErtelenen++;
      continue;
    }

    let pozisyonlar: Pozisyon[] = [];
    let onizlemeMetni = "";
    // The two requests fail one by one (HTTP 500 seen on the position request): a failed
    // preview no longer skips the positions, and each failure is known on its own
    const eksikler: string[] = [];
    try {
      // One request at a time: attachments add several more per ad
      const onizleme = await post<{ ilanMetni?: string; kontenjan?: number } | null>("ilan/GetIlanPreviewPublic", { ilanGuid: i.guid });
      onizlemeMetni = onizleme?.ilanMetni ?? "";
    } catch (e) {
      eksikler.push("metni");
      log(`Kariyer Kapısı ilan metni okunamadı (${i.guid}): ${(e as Error).message}`);
    }
    await nazikBekle();
    try {
      const alt = await post<Pozisyon[] | null>("altilan/GetAltIlanInfoByIlanIdPublic", { ilanGuid: i.guid });
      pozisyonlar = Array.isArray(alt) ? alt : [];
    } catch (e) {
      // An external-link ad (ilanTipi 2) has no positions on the platform; only an
      // on-platform ad loses its quota and per-post requirements here
      if (i.ilanTipi === 1) eksikler.push("pozisyon bilgileri");
      log(`Kariyer Kapısı pozisyonlar okunamadı (${i.guid}): ${(e as Error).message}`);
    }
    await nazikBekle();
    if (eksikler.length) {
      const sayi = (detayHatalari.get(i.guid) ?? 0) + 1;
      detayHatalari.set(i.guid, sayi);
      if (sayi < DETAY_ERTELEME) {
        // Left out, not stored: once stored its id is known and the detail is never
        // requested again by the scan. Unknown, the next run requests it again.
        ertelenen++;
        continue;
      }
      eksikKaydedilen++;
      log(`Kariyer Kapısı: ${i.guid} ${eksikler.join(" ve ")} ${sayi} koşudur okunamıyor, eksik kaydediliyor (günlük yeniden okuma dener)`);
    } else {
      detayHatalari.delete(i.guid);
    }

    // Şehir: pozisyonların kontenjan illerinden profile uyan varsa o. Kontenjanı
    // OLMAYAN pozisyon "bilinmiyor"dur, uyumsuz değil — kalır, model bakar.
    // Bütün pozisyonların kontenjanı var ve hiçbiri uymuyorsa ilan burada elenir —
    // kayıt düşmez; kontenjan illeri değişirse yeniden bakılır.
    const kontenjansiz = pozisyonlar.filter((p) => !p.kontenjanList?.some((k) => k.il));
    const uyanlar = pozisyonlar.filter((p) => uyanSehir(p, sehirler));
    if (sehirler.length && pozisyonlar.length && !uyanlar.length && !kontenjansiz.length) {
      sehirDisi++;
      continue;
    }
    // Posts in other provinces stay in the text, labelled and last: their own texts often
    // carry the shared conditions, and an ad's posts are judged together (12.12.2026)
    // Only with a city preference, and only posts that name a province: a quota list with
    // empty province fields is "unknown", like a post without one
    const ilDisi = new Set(
      sehirler.length ? pozisyonlar.filter((p) => p.kontenjanList?.some((k) => k.il) && !uyanSehir(p, sehirler)) : []
    );
    const gosterilecek = [...uyanlar, ...kontenjansiz, ...ilDisi];
    const ilIcinde = gosterilecek.filter((p) => !ilDisi.has(p));
    // With no city preference the ad's own spread is shown: before 12.11.2026 a post
    // open in 67 provinces was stored as "ADANA" (the first one in the list).
    const tumIller = [...new Set(ilIcinde.flatMap((p) => (p.kontenjanList ?? []).map((k) => k.il).filter(Boolean)))];
    const sehir = sehirler.length
      ? (ilIcinde.map((p) => uyanSehir(p, sehirler)).find(Boolean) ?? undefined)
      : tumIller.length > 3
        ? `Türkiye geneli (${tumIller.length} il)`
        : tumIller.join(", ") || undefined;

    // Links come out before bbcodeTemizle drops them
    const takip = takipDuyurusuMu(i);
    const ekAdaylari = new Map<string, EkAdayi>();
    const govde = bbcodeTemizle(bbcodeEkleri(onizlemeMetni, ekAdaylari, takip));
    const pozisyonGovdeleri = gosterilecek.map((p) => bbcodeTemizle(bbcodeEkleri(p.ilanMetni || "", ekAdaylari, takip)));

    // Order of the sections (aciklamaKur): position fields first, then the
    // requirement/position tables from the attachments (ilan 20, şart 30, tablo 40);
    // position texts (50); what the preview adds to them (general conditions, 55); other
    // provinces' position texts (58); guides and other files last (60, 70). Nothing is
    // cut to a window any more (12.12.2026): every section is kept whole, only the
    // technical safety ceiling (ILAN_MODEL_SINIRI) remains.
    const bolumler: Bolum[] = [];
    if (eksikler.length) bolumler.push({ metin: detayEksikNotu(eksikler.join(" ve ")), oncelik: 0, tavan: ILAN_MODEL_SINIRI });
    // External-link ad without text of its own: the institution's page is the announcement.
    // Its text is a section like the platform's (20, the announcement itself); its
    // documents join the platform's attachment candidates below
    let disSayfa: DisSayfa | undefined;
    let disSayfaBolumu = 0;
    if (i.ilanTipi === 2 && !govde && !pozisyonGovdeleri.some(Boolean) && i.basvuruLinki) {
      if (takip) disSayfa = { durum: "takip" };
      else if (!resmiAdres(i.basvuruLinki)) disSayfa = { durum: "resmiDegil" };
      else {
        disSayfaAcilan++;
        const sayfa = await kurumSayfasiOku(i.basvuruLinki, {
          etiket: `Kariyer Kapısı ${i.guid.slice(0, 8)}`,
          log,
          // Tells the call's own page from a home page or another call's page
          ilan: { baslik: i.ilanBaslik, kurum: i.kurumAdi?.trim() || undefined },
        });
        if (sayfa.durum === "okundu") {
          disSayfa = { durum: "okundu", adres: sayfa.adres, karakter: sayfa.karakter };
          bolumler.push(...sayfa.bolumler);
          disSayfaBolumu = sayfa.bolumler.length;
          for (const e of sayfa.ekler) if (!ekAdaylari.has(e.url)) ekAdaylari.set(e.url, e);
        } else {
          disSayfa = { durum: "okunamadi", neden: sayfa.neden ?? "bilinmiyor" };
          disSayfaOkunamayan++;
        }
        await nazikBekle();
      }
    }
    if (gosterilecek.length) {
      // Every post's fields, whole (was 6k-16k, which cut the last posts of a long ad)
      const pozMetni = gosterilecek.map((p) => pozisyonBasligi(p, sehirler, ilDisi.has(p))).join("\n\n");
      bolumler.push({ baslik: "## Pozisyonlar", metin: pozMetni, oncelik: 10, tavan: ILAN_MODEL_SINIRI });
    }
    // Each position's own text is its own section (ayriTut): merged into a nitelik PDF as
    // a "90 % duplicate" it was cut with the PDF (Tarım ve Orman 128, 12.12.2026), and
    // sibling texts differ only in the decisive line ("Önlisans, KPSS P93 en az 60").
    // Kept whole: no shrink floor, only the safety ceiling.
    gosterilecek.forEach((p, n) => {
      if (!pozisyonGovdeleri[n]) return;
      const disarida = ilDisi.has(p);
      bolumler.push({
        baslik: `## ${pozisyonAdi(p)}${disarida ? IL_DISI : ""}: pozisyon metni`,
        metin: pozisyonGovdeleri[n],
        oncelik: disarida ? 58 : 50,
        tavan: ILAN_MODEL_SINIRI,
        ayriTut: true,
      });
    });
    const genel = genelKisim(govde, pozisyonGovdeleri);
    if (genel) {
      // Kept apart too: absorbed into a long attachment it could fall past that file's cap
      bolumler.push({
        baslik: gosterilecek.length ? "## Genel şartlar" : "## İlan metni",
        metin: genel,
        oncelik: 55,
        tavan: ILAN_MODEL_SINIRI,
        ayriTut: true,
      });
    }

    let ozetSatiri = "";
    let ekKaydi: EkKaydi[] = [];
    if (takip && ekAdaylari.size) {
      // Possibly candidates' names: nothing about these files is fetched or stored but the count
      ozetSatiri = `Ekler: ${ekAdaylari.size} ek, sonuç/takip duyurusu olduğu için okunmadı`;
    } else if (ekAdaylari.size) {
      const sonuc = await ekleriOku([...ekAdaylari.values()], {
        etiket: `Kariyer Kapısı ${i.guid.slice(0, 8)}`,
        log,
        taban: SITE,
        // Every candidate already passed ekMi (official host, /Ups/ or a document extension)
        // or kurumsayfasi.ts sayfaEkleri (official host; a document extension or a download
        // handler on the page's host). /Ups/ and handler links often carry no extension,
        // the real type comes from the bytes
        uzantisizKabul: true,
        // File, scan and time limits: ekleriOku's defaults (safety ceilings, not content
        // rules); lower for an institution page's documents, which are also downloaded only
        // while every redirect stays on an official host (kurumsayfasi.ts resmiIndir)
        ...(disSayfa?.durum === "okundu" ? { indir: resmiIndir, enCokDosya: DIS_SAYFA_EN_COK_DOSYA, enCokGorsel: DIS_SAYFA_EN_COK_TARAMA } : {}),
      });
      bolumler.push(...sonuc.bolumler);
      ozetSatiri = sonuc.ozetSatiri;
      ekKaydi = sonuc.kayit;
      okunanEk += sonuc.bolumler.length;
      disSayfaBolumu += disSayfa ? sonuc.bolumler.length : 0;
    }
    if (disSayfa && !disSayfaBolumu) {
      // Nothing of the institution's page or its documents was read: the link stays, marked partial
      if (disSayfa.durum === "okundu") {
        disSayfa = { durum: "okunamadi", neden: "sayfada ve eklerinde metin okunamadı" };
        disSayfaOkunamayan++;
      }
      bolumler.push({ metin: kurumSitesiNotu(i.basvuruLinki, disSayfa), oncelik: 0, tavan: ILAN_MODEL_SINIRI });
    }
    const aciklama = aciklamaKur(bolumler, ozetSatiri);
    ilanlar.push({
      kaynak: "kariyerkapisi",
      kaynakId: i.guid,
      baslik: i.ilanBaslik.trim(),
      sirket: i.kurumAdi?.trim() || undefined,
      sehir,
      aciklama: aciklama || undefined,
      url: i.ilanTipi === 1 || !i.basvuruLinki ? `${SITE}/IlanDetay?i=${i.guid}` : i.basvuruLinki,
      yayinTarihi: i.basTarih ?? undefined,
      sonBasvuru: i.bitTarih ?? undefined,
      ham: {
        ...i,
        pozisyonSayisi: pozisyonlar.length,
        // Always written: a later complete re-read must overwrite the flag when merged
        detayEksik: eksikler.length ? eksikler.join(" ve ") : false,
        ekler: ekKaydi,
        // Always written: worker/yenidenoku.ts reads ads stored before this field once more
        disSayfa: disSayfa ?? null,
        ...(takip && ekAdaylari.size ? { okunmayanEkSayisi: ekAdaylari.size } : {}),
        ekSurumu: 4,
      },
    });
  }

  if (okunanEk) log(`Kariyer Kapısı: ${okunanEk} ek okundu`);
  if (sehirDisi) log(`Kariyer Kapısı: ${sehirDisi} ilanın kontenjanı ${sehirler.join("/")} dışında, atlandı`);
  const uyarilar = [
    ertelenen ? `${ertelenen} ilanın detay isteği düştü, sonraki taramaya bırakıldı` : "",
    eksikKaydedilen ? `${eksikKaydedilen} ilan ${DETAY_ERTELEME} koşudur detayı okunamadığı için eksik kaydedildi` : "",
    disSayfaOkunamayan ? `${disSayfaOkunamayan} dış bağlantılı ilanın kurum sayfası okunamadı (eksik kaydedildi)` : "",
    disSayfaErtelenen ? `${disSayfaErtelenen} dış bağlantılı ilanın kurum sayfası bu taramanın sınırı (${DIS_SAYFA_SINIRI}) dolduğu için sonraki taramaya bırakıldı` : "",
  ].filter(Boolean);
  if (uyarilar.length) log(`Kariyer Kapısı: ${uyarilar.join("; ")}`);
  return { ilanlar, gorulen: aktif.length, sonGunler, ...(uyarilar.length ? { uyari: uyarilar.join("; ") } : {}) };
}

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

import type { HamIlan } from "../../lib/kariyer";
import { sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import { ILAN_MODEL_SINIRI } from "../../lib/kariyer-prompts";
import { aciklamaKur, ekAdresi, ekleriOku, kisiselListeMi, type Bolum, type EkAdayi, type EkKaydi } from "./ekler";
import { getir, nazikBekle } from "./http";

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

/**
 * Official public hosts besides *.gov.tr: universities, municipalities, schools, the
 * armed forces and the police publish their tables on their own domains
 */
const RESMI_ALAN = /\.(gov|edu|bel|k12|tsk|pol)\.tr$/;
/** Document and spreadsheet files; position tables often come as xls/xlsx/ods */
const EK_UZANTISI = /\.(pdf|docx?|rtf|xlsx?|odt|ods)$/i;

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
  const aktif = liste.filter((i) => !i.bitTarih || new Date(i.bitTarih).getTime() >= simdi);

  const ilanlar: HamIlan[] = [];
  let sehirDisi = 0;
  let okunanEk = 0;
  /** Ads left for the next run because a detail request failed */
  let ertelenen = 0;
  /** Ads stored without part of their detail after DETAY_ERTELEME failed runs */
  let eksikKaydedilen = 0;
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
    if (i.ilanTipi === 2 && !govde && !pozisyonGovdeleri.some(Boolean) && i.basvuruLinki) {
      bolumler.push({ metin: `İlan metni kurum sitesinde: ${i.basvuruLinki}`, oncelik: 0, tavan: ILAN_MODEL_SINIRI });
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
        // Every candidate already passed ekMi (official host, /Ups/ or a document extension);
        // /Ups/ links often carry no extension, the real type comes from the bytes
        uzantisizKabul: true,
        // File, scan and time limits: ekleriOku's defaults (safety ceilings, not content rules)
      });
      bolumler.push(...sonuc.bolumler);
      ozetSatiri = sonuc.ozetSatiri;
      ekKaydi = sonuc.kayit;
      okunanEk += sonuc.bolumler.length;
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
  ].filter(Boolean);
  if (uyarilar.length) log(`Kariyer Kapısı: ${uyarilar.join("; ")}`);
  return { ilanlar, gorulen: aktif.length, sonGunler, ...(uyarilar.length ? { uyari: uyarilar.join("; ") } : {}) };
}

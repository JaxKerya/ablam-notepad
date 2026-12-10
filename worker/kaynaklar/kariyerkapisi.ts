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
import { sadelestir } from "../../lib/kariyer";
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

/** Attachment worth fetching: a file under kariyerkapisi.gov.tr/Ups/, or a pdf/doc(x)/rtf on a *.gov.tr host */
function ekMi(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if ((host === "kariyerkapisi.gov.tr" || host.endsWith(".kariyerkapisi.gov.tr")) && /^\/ups\//i.test(url.pathname)) return true;
  return host.endsWith(".gov.tr") && /\.(pdf|docx?|rtf)$/i.test(url.pathname);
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
  if (/sonuc|davet|cagrilan/.test(s) || kisiselListeMi(i.ilanBaslik)) return true;
  return /duyuru/.test(s) && !/alim|ilani|giris sinavi|yarisma sinav/.test(s);
}

/** Pozisyonun kontenjan illerinden profildeki bir şehre uyanı; uyan yoksa null */
function uyanSehir(p: Pozisyon, sehirler: string[]): string | null {
  const iller = (p.kontenjanList ?? []).map((k) => k.il).filter(Boolean);
  if (!sehirler.length) return iller[0] ?? null;
  const istenen = sehirler.map(sadelestir);
  return iller.find((il) => istenen.includes(sadelestir(il))) ?? null;
}

const pozisyonAdi = (p: Pozisyon) => (p.unvan || p.ilanBaslik || "Pozisyon").trim();

/**
 * The position's fields: title, service class, quota per province, stages. A quota
 * spread over many provinces (81-province posts) is summed up, with the profile's
 * provinces and the first few named, so one post cannot take the whole block.
 */
function pozisyonBasligi(p: Pozisyon, sehirler: string[]): string {
  const liste = (p.kontenjanList ?? []).filter((k) => k.il);
  const yaz = (k: { il: string; kontenjan: number }) => `${k.il} ${k.kontenjan}`;
  let kontenjan = liste.map(yaz).join(", ");
  if (liste.length > 10) {
    const istenen = sehirler.map(sadelestir);
    const uyan = liste.filter((k) => istenen.includes(sadelestir(k.il)));
    const toplam = liste.reduce((t, k) => t + (Number(k.kontenjan) || 0), 0);
    kontenjan =
      `${liste.length} ilde toplam ${toplam} kişi` +
      (uyan.length ? `; ${uyan.map(yaz).join(", ")}` : "") +
      ` (ilk iller: ${liste.slice(0, 5).map(yaz).join(", ")} …)`;
  }
  const asamalar = (p.degerlemeAsamaList ?? []).map((a) => a.asamaAdi).filter(Boolean).join(" → ");
  return [
    `### ${pozisyonAdi(p)}`,
    p.hizmetSinifi ? `Hizmet sınıfı: ${p.hizmetSinifi}` : "",
    kontenjan ? `Kontenjan: ${kontenjan}` : "",
    asamalar ? `Değerlendirme: ${asamalar}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const satirAnahtari = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The preview repeats each position's requirement paragraphs ("Mühendis (Harita)
 * Pozisyonu İçin: … KPSSP3 …"). Left whole, it would swallow the position texts in
 * aciklamaKur's dedupe and then be cut to fit the window, losing exactly those
 * paragraphs (Doğa Koruma: 26 positions, 31k preview). Lines already in a position
 * text are dropped; when little is left, the preview was a copy (Sağlık) and goes.
 */
function genelKisim(govde: string, pozisyonGovdeleri: string[]): string {
  const ortak = new Set(
    pozisyonGovdeleri.flatMap((g) => g.split("\n").map(satirAnahtari)).filter((s) => s.length >= 40)
  );
  if (!ortak.size) return govde;
  const kalan = govde.split("\n").filter((s) => !ortak.has(satirAnahtari(s)));
  const uzunKalan = kalan.map(satirAnahtari).filter((s) => s.length >= 40).join("").length;
  return uzunKalan >= 300 ? kalan.join("\n").replace(/\n{3,}/g, "\n\n").trim() : "";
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
  for (const i of aktif) {
    if (bilinenKimlikler.has(i.guid)) continue;
    if (ilanlar.length >= detaySiniri) break;

    let pozisyonlar: Pozisyon[] = [];
    let onizlemeMetni = "";
    try {
      // One request at a time: attachments add several more per ad
      const onizleme = await post<{ ilanMetni?: string; kontenjan?: number } | null>("ilan/GetIlanPreviewPublic", { ilanGuid: i.guid });
      onizlemeMetni = onizleme?.ilanMetni ?? "";
      await nazikBekle();
      const alt = await post<Pozisyon[] | null>("altilan/GetAltIlanInfoByIlanIdPublic", { ilanGuid: i.guid });
      pozisyonlar = Array.isArray(alt) ? alt : [];
    } catch (e) {
      log(`Kariyer Kapısı detay okunamadı (${i.guid}): ${(e as Error).message}`);
    }
    await nazikBekle();

    // Şehir: pozisyonların kontenjan illerinden profile uyan varsa o. Kontenjanı
    // OLMAYAN pozisyon "bilinmiyor"dur, uyumsuz değil — kalır, model bakar.
    // Bütün pozisyonların kontenjanı var ve hiçbiri uymuyorsa ilan burada elenir —
    // kayıt düşmez; kontenjan illeri değişirse yeniden bakılır.
    const kontenjansiz = pozisyonlar.filter((p) => !p.kontenjanList?.length);
    const uyanlar = pozisyonlar.filter((p) => uyanSehir(p, sehirler));
    if (sehirler.length && pozisyonlar.length && !uyanlar.length && !kontenjansiz.length) {
      sehirDisi++;
      continue;
    }
    const gosterilecek = uyanlar.length || kontenjansiz.length ? [...uyanlar, ...kontenjansiz] : pozisyonlar;
    // With no city preference the ad's own spread is shown: before 12.11.2026 a post
    // open in 67 provinces was stored as "ADANA" (the first one in the list).
    const tumIller = [...new Set(gosterilecek.flatMap((p) => (p.kontenjanList ?? []).map((k) => k.il).filter(Boolean)))];
    const sehir = sehirler.length
      ? (gosterilecek.map((p) => uyanSehir(p, sehirler)).find(Boolean) ?? undefined)
      : tumIller.length > 3
        ? `Türkiye geneli (${tumIller.length} il)`
        : tumIller.join(", ") || undefined;

    // Links come out before bbcodeTemizle drops them
    const takip = takipDuyurusuMu(i);
    const ekAdaylari = new Map<string, EkAdayi>();
    const govde = bbcodeTemizle(bbcodeEkleri(onizlemeMetni, ekAdaylari, takip));
    const pozisyonGovdeleri = gosterilecek.map((p) => bbcodeTemizle(bbcodeEkleri(p.ilanMetni || "", ekAdaylari, takip)));

    // Order inside the model's window (aciklamaKur): position fields first, so a cut
    // never loses "büro personeli, KPSS P93, Ankara 2 kişi" (denetim bulgusu); then
    // the requirement/position tables from the attachments (ilan 20, şart 30,
    // tablo 40); position texts (near-copies of each other drop out); what the
    // preview adds to them (general conditions); guides and other files last (60, 70).
    const bolumler: Bolum[] = [];
    if (i.ilanTipi === 2 && !govde && !pozisyonGovdeleri.some(Boolean) && i.basvuruLinki) {
      bolumler.push({ metin: `İlan metni kurum sitesinde: ${i.basvuruLinki}`, oncelik: 0, tavan: 1_000 });
    }
    if (gosterilecek.length) {
      // Scaled with the number of posts: a fixed 6k cut Doğa Koruma's 26 posts short
      const pozTavan = Math.min(16_000, Math.max(6_000, gosterilecek.length * 1_200));
      const pozMetni = gosterilecek.map((p) => pozisyonBasligi(p, sehirler)).join("\n\n");
      bolumler.push({ baslik: "## Pozisyonlar", metin: pozMetni, oncelik: 10, tavan: pozTavan, enAz: pozTavan });
    }
    // Doğa Koruma has 26 positions: each text gets a short share (they run 0.5-1.7k).
    // With few positions one of them may be the whole announcement (Sağlık: 11.8k,
    // the preview a copy of it), so it may take the window.
    const cokPozisyon = gosterilecek.length > 5;
    gosterilecek.forEach((p, n) => {
      if (!pozisyonGovdeleri[n]) return;
      bolumler.push({
        baslik: `## ${pozisyonAdi(p)}: pozisyon metni`,
        metin: pozisyonGovdeleri[n],
        oncelik: 50,
        tavan: cokPozisyon ? 2_000 : 24_000,
        enAz: cokPozisyon ? 1_000 : 2_000,
      });
    });
    const genel = genelKisim(govde, pozisyonGovdeleri);
    if (genel) {
      bolumler.push({ baslik: gosterilecek.length ? "## Genel şartlar" : "## İlan metni", metin: genel, oncelik: 55, tavan: 30_000, enAz: 4_000 });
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
        enCokGorsel: 1,
        tavan: { ilan: 8_000 },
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
        ekler: ekKaydi,
        ...(takip && ekAdaylari.size ? { okunmayanEkSayisi: ekAdaylari.size } : {}),
        ekSurumu: 2,
      },
    });
  }

  if (okunanEk) log(`Kariyer Kapısı: ${okunanEk} ek okundu`);
  if (sehirDisi) log(`Kariyer Kapısı: ${sehirDisi} ilanın kontenjanı ${sehirler.join("/")} dışında, atlandı`);
  return { ilanlar, gorulen: aktif.length };
}

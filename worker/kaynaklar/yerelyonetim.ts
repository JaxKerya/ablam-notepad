// Yerel Yönetimler collector — yerelyonetimler.csb.gov.tr (Ministry of
// Environment, Urbanisation and Climate Change, General Directorate of Local
// Authorities).
//
// Municipalities publish their civil-servant and contract hiring here as
// "duyuru" pages whose URL ends in a stable numeric id (…-duyuru-478728).
// /duyurular only shows the latest 12 and ignores ?page=, so the list comes
// from sitemap.xml (advertised in robots.txt), which has every announcement
// with its date. The slug carries the province ("tokat-ili-tanoba-belediye-…")
// and the kind ("…-memur-alim-ilani", "…-iptal-ilani"), so the city and
// cancellation filters run before any detail request. The detail page has a
// one-paragraph summary; the real announcement (post, KPSS score type and
// minimum, requirements) is the attached DOCX, PDF or RTF (tables also as
// XLS/XLSX/ODS).
// robots.txt allows everything except /uploads/, /system/ and similar
// (checked 10.11.2026); attachments live on webdosya.csb.gov.tr.

import type { HamIlan } from "../../lib/kariyer";
import { sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import { metniToparla } from "./belge";
import { EK_TAVANI, aciklamaKur, ekleriOku, ekSinifi, kisiselListeMi, type Bolum, type EkAdayi, type EkKaydi } from "./ekler";
import { getir, gomuluBelgeAdresleri, metneCevir, nazikBekle } from "./http";
import { takipHedefi, takipTuru, tamIptalMi, type KayitliIlan, type TakipBaglantisi } from "./takip";

const SITE = "https://yerelyonetimler.csb.gov.tr";
/** Name given to the announcement file itself; its section is headed "## İlan metni" */
const ANA_EK_ADI = "İlan metni";

export interface YerelYonetimSecenekleri {
  /** Profile cities; empty = every province */
  sehirler?: string[];
  bilinenKimlikler: Set<string>;
  /** Stored open ads, for linking later cancellation/correction notices to them */
  kayitlilar?: KayitliIlan[];
  /** Notices already linked to any stored ad of the source; never linked again */
  bagliDuyurular?: ReadonlySet<string>;
  /** Notices (detail + attachments) read per run for stored ads */
  takipSiniri?: number;
  /** Announcements older than this are ignored (application windows are short) */
  enEskiGun?: number;
  /** Detail pages + attachments fetched per run */
  detaySiniri?: number;
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (mesaj: string) => void;
}

interface ListeOgesi {
  id: string;
  url: string;
  /** URL slug without the id: "tokat-ili-tanoba-belediye-…-memur-alim-ilani" */
  kisaAd: string;
  tarih: Date | null;
}

/** Every announcement in sitemap.xml, newest first */
export function haritayiAyikla(xml: string): ListeOgesi[] {
  const desen =
    /<loc>(https:\/\/yerelyonetimler\.csb\.gov\.tr\/([^<]*?)-duyuru-(\d+))<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g;
  const ogeler: ListeOgesi[] = [];
  for (const m of xml.matchAll(desen)) {
    // News items ("/haberler/…-duyuru-…") are articles, not announcements
    if (m[2].includes("/")) continue;
    const tarih = m[4] ? new Date(`${m[4].slice(0, 10)}T00:00:00Z`) : null;
    ogeler.push({ id: m[3], url: m[1], kisaAd: m[2], tarih: tarih && !isNaN(tarih.getTime()) ? tarih : null });
  }
  return ogeler.sort((a, b) => Number(b.id) - Number(a.id));
}

/** Hiring announcements only: cancellations, results and corrections are not jobs */
export function alimIlaniMi(kisaAd: string): boolean {
  // "…-kpss-b-sonuclarina-gore-memur-alimi": its only "sonuc" is the ranking basis
  const ad = sonucaGoreAlimMi(kisaAd) ? kisaAd.replace(/sonuc/g, "") : kisaAd;
  if (/iptal|sonuc|duzeltme|erteleme|degisikli[kg]|gorevde-yukselme/.test(ad)) return false;
  // Call-up and ranking pages ("…-sozlu-sinava-cagrilan-adaylar", "…-basari-listesi")
  if (kisiselListeMi(kisaAd.replace(/-/g, " "))) return false;
  return /alim|alin|atanmak|istihdam|personel/.test(ad);
}

/**
 * "tokat-ili-tanoba-…" or "izmir-buyuksehir-belediye-…" -> "tokat" / "izmir"
 * (same form as sadelestir); other slugs give null (city unknown)
 */
/**
 * A slug split into the issuing body, up to its "belediye"/"idaresi"/"birligi" word with
 * the suffix dropped ("samsun-ili-asarcik-belediyesinin-…" and "…-asarcik-belediye-
 * baskanligina-…" both give "samsun ili asarcik belediye"), and the words after it. The
 * body is "" when the slug names none; such a notice is never linked.
 */
export function yerelKurum(kisaAd: string): { kurum: string; geri: string } {
  const kelimeler = kisaAd.split("-");
  const son = kelimeler.findIndex((k) => /^(belediye|idare|birli[gk])/.test(k));
  if (son <= 0) return { kurum: "", geri: kelimeler.join(" ") };
  const kok = kelimeler[son].match(/^(belediye|idare|birli[gk])/)?.[1].replace(/g$/, "k") ?? kelimeler[son];
  return { kurum: [...kelimeler.slice(0, son), kok].join(" "), geri: kelimeler.slice(son + 1).join(" ") };
}

/** Slug of a stored announcement's address (…/<slug>-duyuru-<id>) */
const adrestenKisaAd = (url: string | null) => url?.match(/csb\.gov\.tr\/([^/?#]+?)-duyuru-\d+/)?.[1] ?? "";

/**
 * A cancellation/correction slug -> the stored ad it refers to: same issuing body, an
 * older id, and the slugs' words agree (worker/kaynaklar/takip.ts takipHedefi).
 */
export function yerelTakipHedefi(o: Pick<ListeOgesi, "id" | "kisaAd" | "tarih">, kayitlilar: KayitliIlan[]) {
  const duyuru = yerelKurum(o.kisaAd);
  if (!duyuru.kurum) return null;
  const adaylar = kayitlilar
    .filter((a) => Number(a.kaynakId) < Number(o.id))
    .map((a) => {
      const k = yerelKurum(adrestenKisaAd(a.url));
      return { ...a, kurum: k.kurum, baslik: k.geri };
    })
    .filter((a) => a.kurum);
  const eslesme = takipHedefi({ kurum: duyuru.kurum, baslik: duyuru.geri, tarih: o.tarih?.toISOString() ?? null }, adaylar);
  // Back to the stored record (the matching used slug words in place of the title)
  return eslesme ? { ...eslesme, hedef: kayitlilar.find((a) => a.kaynakId === eslesme.hedef.kaynakId) ?? eslesme.hedef } : null;
}

export function ilKisaAdi(kisaAd: string): string | null {
  const m = kisaAd.match(/^([a-z]+(?:-[a-z]+)?)-(?:ili|buyuksehir)-/);
  return m ? m[1].replace(/-/g, " ") : null;
}

/** "TOKAT İLİ …" / "İZMİR BÜYÜKŞEHİR …" -> "Tokat" / "İzmir". \b does not work next to "İ" */
function ilAdi(baslik: string): string | null {
  const m = baslik.toLocaleUpperCase("tr").match(/^\s*([A-ZÇĞİÖŞÜ ]+?)\s+(?:İLİ|BÜYÜKŞEHİR)(?=\s|$)/);
  if (!m) return null;
  const ad = m[1].trim().toLocaleLowerCase("tr");
  return ad.charAt(0).toLocaleUpperCase("tr") + ad.slice(1);
}

/** Title, summary text and attachment links of a detail page */
async function detayOku(url: string): Promise<{ baslik: string; ozet: string; ekler: string[] }> {
  const html = await (await getir(url)).text();
  const baslik = metneCevir(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const govde = html.match(/<h1[\s\S]*?(?=Duyurulara geri d)/)?.[0] ?? "";
  // Spreadsheets too: a municipality may post its position table as xls/xlsx/ods
  const ekler = [...new Set([...govde.matchAll(/href="(https:\/\/webdosya\.csb\.gov\.tr\/[^"]+\.(?:docx?|pdf|rtf|xlsx?|odt|ods))"/gi)].map((m) => m[1]))]
    // Site-wide files on every page: a council guide under /dokumanlar/ and the
    // mayoral election "pusula" sample DOCX, whose URL looks like an attachment's
    .filter((e) => !/\/dokumanlar\//.test(e) && !/pusula/i.test(e.split("/").pop() ?? ""));
  // Documents embedded in the body (<iframe>/<embed>/<object>) on the same file host count too
  const gomulu = gomuluBelgeAdresleri(govde, url);
  const alinan = gomulu.filter((e) => /^https:\/\/webdosya\.csb\.gov\.tr\//.test(e));
  return {
    baslik,
    ozet: metniToparla(metneCevir(govde, { gomuluBelgeNotu: alinan.length < gomulu.length })),
    ekler: [...new Set([...ekler, ...alinan])],
  };
}

/**
 * Attachment links -> ekleriOku candidates. The links have no text, so classes come
 * from file names. The announcement itself is the first file named as one ("…-Ilan-…"),
 * else the first file that is not a form, regulation or list; it is read as "ana"
 * (a header-only text layer counts as a scan) and comes first.
 */
export function ekAdaylari(ekler: string[]): EkAdayi[] {
  const siniflar = ekler.map((u) => {
    const son = u.split("/").pop() ?? "";
    try {
      return ekSinifi(decodeURIComponent(son));
    } catch {
      return ekSinifi(son);
    }
  });
  let ana = siniflar.indexOf("ilan");
  if (ana < 0) ana = siniflar.findIndex((s) => s !== "kisisel" && s !== "form" && s !== "mevzuat");
  // Only forms/regulations by name: the announcement may still be one of them
  // ("Başvuru Formu ve İlan Metni"), so the first file that is not a candidate list is read
  if (ana < 0) ana = siniflar.findIndex((s) => s !== "kisisel");
  return ekler.map((url, i) => (i === ana ? { url, ad: ANA_EK_ADI, sinif: "ilan", rol: "ana" } : { url, ad: "" }));
}

/**
 * Last day of the application window, "YYYY-MM-DD", or undefined.
 * Announcements state it as "… 16/12/2026-18/12/2026 tarihleri arasında …";
 * the sentence does not always say "başvurular" right before the dates
 * (Gaziosmanpaşa: "belgelerini 07/12/2026-11/12/2026 tarihleri arasında"), so
 * the word is only required nearby. Exam and objection dates use the same
 * date format, hence the strict rules: a range followed by "tarihleri
 * arasında", "başvur…" close to it, a sane window, and every such range
 * agreeing on the end date. Anything else returns undefined and the scoring
 * model's own reading stays in charge (measured 12.11.2026).
 */
export function sonBasvuruBul(metin: string, yayin?: Date | null): string | undefined {
  const desen =
    /(\d{1,2})[./](\d{1,2})[./](20\d{2})\s*(?:[-–—]|ile|ila|ve)?\s*(\d{1,2})[./](\d{1,2})[./](20\d{2})\s+tarihleri\s+aras[ıi]nda/gi;
  const gun = (g: string, a: string, y: string) => {
    const t = new Date(Date.UTC(Number(y), Number(a) - 1, Number(g)));
    // Date.UTC rolls 31/02 over to March; such a date is a typo, not a deadline
    return t.getUTCDate() === Number(g) && t.getUTCMonth() === Number(a) - 1 ? t : null;
  };
  const bitisler = new Set<string>();
  for (const m of metin.matchAll(desen)) {
    const cevre = metin.slice(Math.max(0, m.index - 250), m.index + m[0].length + 120);
    if (!/başvur/i.test(cevre)) continue;
    const bas = gun(m[1], m[2], m[3]);
    const bit = gun(m[4], m[5], m[6]);
    if (!bas || !bit) return undefined;
    const sure = (bit.getTime() - bas.getTime()) / 86_400_000;
    if (sure < 0 || sure > 45) return undefined;
    // An application window far from the publication date is some other range
    if (yayin && Math.abs(bit.getTime() - yayin.getTime()) > 120 * 86_400_000) return undefined;
    bitisler.add(bit.toISOString().slice(0, 10));
  }
  return bitisler.size === 1 ? [...bitisler][0] : undefined;
}

export async function yerelYonetimTara(secenekler: YerelYonetimSecenekleri) {
  const { sehirler = [], bilinenKimlikler, enEskiGun = 30, detaySiniri = 15, takipSiniri = 5 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const log = secenekler.log ?? (() => {});
  const istenen = sehirler.map(sadelestir);

  const harita = haritayiAyikla(await (await getir(`${SITE}/sitemap.xml`)).text());
  if (!harita.length) throw new Error("site haritasında duyuru yok (yapı değişmiş olabilir)");
  const sinir = bugun.getTime() - enEskiGun * 86_400_000;
  const liste = harita.filter((o) => !o.tarih || o.tarih.getTime() >= sinir);

  const ilanlar: HamIlan[] = [];
  let sehirDisi = 0;
  for (const o of liste) {
    if (bilinenKimlikler.has(o.id) || !alimIlaniMi(o.kisaAd)) continue;
    const il = ilKisaAdi(o.kisaAd);
    if (istenen.length && il && !istenen.includes(il)) {
      sehirDisi++;
      continue;
    }
    if (ilanlar.length >= detaySiniri) break;

    let baslik = "";
    let ozet = "";
    let ekBolumleri: Bolum[] = [];
    let ekKaydi: EkKaydi[] = [];
    let ozetSatiri = "";
    let ekVar = false;
    let detayOkundu = false;
    try {
      await nazikBekle();
      const d = await detayOku(o.url);
      baslik = d.baslik;
      ozet = d.ozet;
      detayOkundu = true;
      ekVar = d.ekler.length > 0;
      if (ekVar) {
        // File, scan and time limits: ekleriOku's defaults (safety ceilings, not content rules)
        const sonuc = await ekleriOku(ekAdaylari(d.ekler), { etiket: `Yerel Yönetimler (${o.id})`, log, taban: SITE });
        // The announcement file keeps the heading it always had
        ekBolumleri = sonuc.bolumler.map((b) => (b.baslik === `## Ek: ${ANA_EK_ADI}` ? { ...b, baslik: `## ${ANA_EK_ADI}` } : b));
        ekKaydi = sonuc.kayit;
        ozetSatiri = sonuc.ozetSatiri;
      }
    } catch (e) {
      log(`Yerel Yönetimler: detay okunamadı (${o.id}): ${(e as Error).message}`);
    }
    // The summary alone never names the post or the education requirement, so
    // such an announcement is scored blind; make that visible in the run log
    if (detayOkundu && !ekBolumleri.length) {
      log(`Yerel Yönetimler: ilan metni yok, yalnızca özet (${o.id}): ${ekVar ? "ek okunamadı" : "sayfada okunabilir ek yok"}`);
    }
    // Attachments first, then the page text (usually a ~500-character summary, sometimes
    // the announcement itself), kept whole: the class cap is the safety ceiling (was 2k)
    const aciklama = aciklamaKur([...ekBolumleri, { metin: ozet, oncelik: 80, tavan: EK_TAVANI.ilan }], ozetSatiri);
    const anaMetin = ekBolumleri.find((b) => b.baslik === `## ${ANA_EK_ADI}`)?.metin;
    // Without the detail page the slug is the only title there is
    const gosterilen = baslik || o.kisaAd.replace(/-/g, " ").toLocaleUpperCase("tr");

    ilanlar.push({
      kaynak: "yerelyonetim",
      kaynakId: o.id,
      baslik: gosterilen,
      sirket: gosterilen.match(/^(?:.+?\s+İLİ\s+)?(.+?(?:BELEDİYE(?:Sİ| BAŞKANLIĞI)?|İL ÖZEL İDARESİ|BİRLİĞİ))/)?.[1]?.trim(),
      sehir: ilAdi(gosterilen) ?? undefined,
      aciklama: aciklama || undefined,
      url: o.url,
      yayinTarihi: o.tarih?.toISOString(),
      // The announcement file holds the application window; other files may carry exam dates
      sonBasvuru: sonBasvuruBul(anaMetin ?? ekBolumleri.map((b) => b.metin).join("\n"), o.tarih),
      ham: { id: o.id, ekSayisi: ekBolumleri.length, ekler: ekKaydi, ekSurumu: 4 },
    });
  }

  if (sehirDisi) log(`Yerel Yönetimler: ${sehirDisi} ilan ${sehirler.join("/")} dışında, atlandı`);

  // Cancellation, correction, postponement and change notices (left out by alimIlaniMi)
  // of a stored open ad: the notice's page and files are read and linked to the ad
  // (worker/takip.ts). A whole cancellation closes the ad only when the slugs agree closely.
  const takipler: TakipBaglantisi[] = [];
  const kayitli = (secenekler.kayitlilar ?? []).filter((a) => bilinenKimlikler.has(a.kaynakId));
  for (const o of kayitli.length ? liste : []) {
    if (takipler.length >= takipSiniri) break;
    const kelimeler = o.kisaAd.replace(/-/g, " ");
    const tur = takipTuru(kelimeler);
    if (!tur || alimIlaniMi(o.kisaAd) || /sonuc/.test(o.kisaAd) || kisiselListeMi(kelimeler)) continue;
    if (secenekler.bagliDuyurular?.has(o.id)) continue;
    const eslesme = yerelTakipHedefi(o, kayitli);
    if (!eslesme || eslesme.hedef.takip.includes(o.id) || takipler.some((t) => t.hedefKaynakId === eslesme.hedef.kaynakId)) continue;
    let metin = "";
    let baslik = "";
    try {
      await nazikBekle();
      const d = await detayOku(o.url);
      baslik = d.baslik;
      const ekler = d.ekler.length ? await ekleriOku(ekAdaylari(d.ekler), { etiket: `Yerel Yönetimler duyurusu (${o.id})`, log, taban: SITE }) : null;
      metin = aciklamaKur([...(ekler?.bolumler ?? []), { metin: d.ozet, oncelik: 80, tavan: EK_TAVANI.ilan }], ekler?.ozetSatiri ?? "");
    } catch (e) {
      log(`Yerel Yönetimler: duyuru okunamadı (${o.id}): ${(e as Error).message}`);
    }
    const yeniSon = tur === "uzatma" && metin ? sonBasvuruBul(metin, o.tarih) : undefined;
    takipler.push({
      hedefKaynakId: eslesme.hedef.kaynakId,
      duyuruKimligi: o.id,
      baslik: baslik || kelimeler.toLocaleUpperCase("tr"),
      tur,
      tamIptal: eslesme.guclu && tamIptalMi(kelimeler),
      metin,
      ...(o.tarih ? { tarih: o.tarih.toISOString().slice(0, 10) } : {}),
      ...(yeniSon ? { sonBasvuru: yeniSon } : {}),
    });
  }
  return { ilanlar, gorulen: liste.length, takipler };
}

// Linking later notices to stored ads: corrections ("düzeltme", "zeyilname"),
// deadline extensions ("süre uzatımı") and cancellations ("iptal").
//
// A collector reads an ad once; its id is known from then on and the page is not
// opened again. A notice published later by the same institution (Kamu İlan,
// ilan.gov.tr, Yerel Yönetimler) used to be skipped by its title and never reached
// the stored ad: the scorer kept judging the old conditions and a cancelled ad stayed
// open. The pure matching lives here; worker/takip.ts writes the result.
//
// Matching is conservative on purpose: a wrong link puts another ad's text in front
// of this one. Same institution, a notice keyword in the title, and either a strong
// title overlap with exactly one stored ad, or (for a bare "DÜZELTME İLANI" title,
// which names nothing) the institution having exactly one stored open ad.

import { sadelestir } from "../../lib/kariyer";

export type TakipTuru = "iptal" | "duzeltme" | "uzatma";

/** A stored open ad of the source, as the collectors see it (worker/takip.ts kayitlilariOku) */
export interface KayitliIlan {
  kaynakId: string;
  /** Institution (sirket column) */
  kurum: string;
  baslik: string;
  url: string | null;
  /** yayin_tarihi, "YYYY-MM-DD" */
  yayin: string | null;
  /** son_basvuru, "YYYY-MM-DD" */
  sonBasvuru: string | null;
  /** First seen (timestamptz) */
  gorulme: string;
  /** Ids of the notices already linked to this ad */
  takip: string[];
  /** ham.takip exists: the notices attached when it was stored are listed there too */
  takipBilinir: boolean;
  /** Kamu İlan: notices put in front of the text when the ad was stored (ham.duyuruNotu) */
  duyuruNotu: number;
}

/** A notice linked to a stored ad; worker/takip.ts takipleriUygula applies it */
export interface TakipBaglantisi {
  /** kaynak_id of the stored ad */
  hedefKaynakId: string;
  /** The notice's own id in the source; kept in the ad's ham.takip so it is linked once */
  duyuruKimligi: string;
  baslik: string;
  tur: TakipTuru;
  /** The whole announcement is cancelled: the ad is marked removed (kaldirildi) */
  tamIptal: boolean;
  /** The notice's text ("" when it could not be read) */
  metin: string;
  /** Publication day of the notice, "YYYY-MM-DD" */
  tarih?: string;
  /** New deadline stated by an extension notice; applied only when later than the stored one */
  sonBasvuru?: string;
}

/**
 * Kind of a notice from its title, or null when the title is not a notice.
 * "İptal Edilen İlanın Yerine 5 Personel Alımı" is a new opening, not a notice.
 * A title that is both an extension and a cancellation is only a correction (note, no flag).
 */
export function takipTuru(baslik: string): TakipTuru | null {
  const s = sadelestir(baslik);
  if (/\byerine\b/.test(s)) return null;
  const uzatma = /\bsure (uzatim|uzatil)|\buzatim|\buzatil|\buzatma/.test(s);
  const iptal = /\biptal/.test(s);
  if (uzatma && iptal) return "duzeltme";
  if (uzatma) return "uzatma";
  if (iptal) return "iptal";
  // "Değişikliği" folds to "degisikligi" (k -> ğ -> g)
  if (/duzeltme|duletme|zeyilname|degisikli[kg]|ertele/.test(s)) return "duzeltme";
  return null;
}

/** A cancellation of the whole announcement, not of some positions, an exam or a clause */
export function tamIptalMi(baslik: string): boolean {
  if (takipTuru(baslik) !== "iptal") return false;
  return !/kadro|pozisyon|unvan|kismi|bazi|sinav|mulakat|madde|kontenjan|\bil(ce)?\b/.test(sadelestir(baslik));
}

/** Words that say nothing about which announcement is meant */
const DOLGU = new Set([
  "ilan", "ilani", "ilanin", "ilanina", "ilaninda", "ilaninin", "ilanlari", "duyuru", "duyurusu", "hk", "hakkinda",
  "ile", "ve", "ait", "icin", "ilgili", "uzere", "olarak", "yapilan", "yayimlanan", "yayinlanan", "edilen", "tarihli",
  "sayili", "nolu", "no", "ilk", "defa", "atanmak", "edilmistir", "edildi", "yapilmistir", "baskanligi", "baskanligina", "baskanliginca", "ili", "t", "c", "tc",
  "iptal", "iptali", "duzeltme", "duzeltmesi", "duletme", "zeyilname", "zeyilnamesi", "sure", "suresi", "uzatimi",
  "uzatim", "uzatilmasi", "uzatildi", "uzatma", "degisiklik", "degisikligi", "erteleme", "ertelenmesi", "ertelendi",
]);

/** Significant words of a title: folded, without filler, notice words and the institution's own name */
export function anlamliKelimeler(baslik: string, kurum = ""): string[] {
  const kurumKelimeleri = new Set(sadelestir(kurum).split(" "));
  return [...new Set(sadelestir(baslik).split(" "))].filter((k) => k && !DOLGU.has(k) && !kurumKelimeleri.has(k) && (k.length >= 2 || /\d/.test(k)));
}

/** "alim" ~ "alimi", "baskanligi" ~ "baskanligina"; numbers must be equal */
function kelimeUyar(a: string, b: string): boolean {
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  return Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a));
}

export interface Ortusme {
  ortak: number;
  /** Share of the notice's words found in the ad's title */
  duyuruPayi: number;
  /** Share of the ad's words found in the notice's title */
  ilanPayi: number;
}

export function baslikOrtusmesi(duyuru: string, ilan: string, kurum = ""): Ortusme {
  const d = anlamliKelimeler(duyuru, kurum);
  const i = anlamliKelimeler(ilan, kurum);
  const ortak = d.filter((k) => i.some((j) => kelimeUyar(k, j))).length;
  return { ortak, duyuruPayi: d.length ? ortak / d.length : 0, ilanPayi: i.length ? ortak / i.length : 0 };
}

/**
 * The stored ad a notice refers to, or null when it cannot be told safely.
 * guclu: the titles agree closely (the only case a cancellation may close the ad). Every
 * significant word of the ad must be in the notice: "İtfaiye Eri Alımı İptal İlanı" covers
 * only part of "İtfaiye Eri ve Zabıta Memuru Alımı", so it adds a note but does not close it.
 */
export function takipHedefi(
  duyuru: { kurum: string; baslik: string; tarih?: string | null },
  adaylar: KayitliIlan[]
): { hedef: KayitliIlan; guclu: boolean } | null {
  const kurum = sadelestir(duyuru.kurum);
  if (!kurum) return null;
  const gun = duyuru.tarih?.slice(0, 10);
  // A notice cannot refer to an ad published after it
  const ayni = adaylar.filter((a) => sadelestir(a.kurum) === kurum && (!gun || !a.yayin || a.yayin.slice(0, 10) <= gun));
  if (!ayni.length) return null;
  if (anlamliKelimeler(duyuru.baslik, duyuru.kurum).length < 2) {
    // A bare "DÜZELTME İLANI": only when the institution has one stored open ad
    return ayni.length === 1 ? { hedef: ayni[0], guclu: false } : null;
  }
  const puan = (o: Ortusme) => o.duyuruPayi + o.ilanPayi;
  const uyan = ayni
    .map((a) => ({ a, o: baslikOrtusmesi(duyuru.baslik, a.baslik, duyuru.kurum) }))
    .filter(({ o }) => o.ortak >= 2 && o.duyuruPayi >= 0.7 && o.ilanPayi >= 0.4)
    .sort((x, y) => puan(y.o) - puan(x.o));
  if (!uyan.length) return null;
  // Several close titles (Rize's seven "… mühendisi alım" calls): only a clear winner
  // counts; two rounds of the same institution with the same title are not decided here
  if (uyan.length > 1 && puan(uyan[0].o) - puan(uyan[1].o) < 0.15) return null;
  const { a, o } = uyan[0];
  return { hedef: a, guclu: o.duyuruPayi >= 0.8 && o.ilanPayi >= 1 };
}

const TUR_ACIKLAMASI: Record<TakipTuru, string> = {
  iptal: "Kurum bu ilanı ya da bir kısmını iptal etmiş olabilir.",
  duzeltme: "Kurum ilanın koşullarını değiştirmiş olabilir.",
  uzatma: "Kurum başvuru süresini uzatmış olabilir.",
};

/** The note put in front of the stored ad's text; the scorer reads it first */
export function takipNotu(b: Pick<TakipBaglantisi, "baslik" | "tur" | "metin" | "tarih" | "tamIptal">): string {
  const govde = b.metin ? `Duyurunun metni: ${b.metin}` : "Duyurunun metni okunamadı; ilanın aslından doğrulanmalı.";
  const tur = b.tamIptal ? "Kurum bu ilanı iptal etmiş." : TUR_ACIKLAMASI[b.tur];
  return `[Dikkat: kurum bu ilan kaydedildikten sonra ayrı bir duyuru yayımladı${b.tarih ? ` (${b.tarih})` : ""}: "${b.baslik}". ${tur} ${govde}]`;
}

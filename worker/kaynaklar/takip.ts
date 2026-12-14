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
  /**
   * The deadline has passed (kept for a while: an extension is often published on or after
   * the old deadline, 1170 İçişleri 4/B 11 -> 18.12.2026). Only an extension may target it.
   */
  suresiGecti?: boolean;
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
 * Institution key for matching: ilan.gov.tr names the same ministry "T.C. İÇİŞLERİ
 * BAKANLIĞI" on one ad and "İÇİŞLERİ BAKANLIĞI" on its extension notice.
 */
export function kurumAnahtari(kurum: string): string {
  return sadelestir(kurum).replace(/^(?:t c|tc) /, "");
}

/** Candidates a notice of this kind may target: an ad past its deadline only for an extension */
export function takipAdaylari(adaylar: KayitliIlan[], tur?: TakipTuru | null): KayitliIlan[] {
  return tur === "uzatma" ? adaylar : adaylar.filter((a) => !a.suresiGecti);
}

/**
 * A notice title that names nothing but the notice and the institution ("SÜRE UZATIM
 * İLANI", "Süre Uzatımı İlanı ( İçişleri Bakanlığı )"). It has no position in it, so it is
 * never stored as an ad of its own: it is only linked to the ad it refers to.
 */
export function yalinDuyuruMu(baslik: string, kurum = ""): boolean {
  return takipTuru(baslik) !== null && anlamliKelimeler(baslik, kurum).length < 2;
}

/**
 * The stored ad a notice refers to, or null when it cannot be told safely.
 * guclu: the titles agree closely (the only case a cancellation may close the ad). Every
 * significant word of the ad must be in the notice: "İtfaiye Eri Alımı İptal İlanı" covers
 * only part of "İtfaiye Eri ve Zabıta Memuru Alımı", so it adds a note but does not close it.
 */
export function takipHedefi(
  duyuru: { kurum: string; baslik: string; tarih?: string | null; tur?: TakipTuru | null },
  adaylar: KayitliIlan[]
): { hedef: KayitliIlan; guclu: boolean } | null {
  const kurum = kurumAnahtari(duyuru.kurum);
  if (!kurum) return null;
  const gun = duyuru.tarih?.slice(0, 10);
  // A notice cannot refer to an ad published after it. Uniqueness is decided over all the
  // institution's stored ads, expired ones included; only then is a winner this kind of
  // notice may not target (takipAdaylari) dropped
  // A correction or cancellation published after an ad's deadline is not about that ad: an
  // expired earlier round with the same title must not tie with the open one
  const eskidi = (a: KayitliIlan) => duyuru.tur !== "uzatma" && a.suresiGecti && !!gun && !!a.sonBasvuru && a.sonBasvuru.slice(0, 10) < gun;
  const ayni = adaylar.filter(
    (a) => kurumAnahtari(a.kurum) === kurum && (!gun || !a.yayin || a.yayin.slice(0, 10) <= gun) && !eskidi(a)
  );
  const izinli = new Set(takipAdaylari(ayni, duyuru.tur));
  if (!ayni.length) return null;
  if (anlamliKelimeler(duyuru.baslik, duyuru.kurum).length < 2) {
    // A bare "DÜZELTME İLANI": only when the institution has one stored ad, and it is
    // open. An expired one is reached only through metinHedefi, which checks its dates.
    return ayni.length === 1 && !ayni[0].suresiGecti && izinli.has(ayni[0]) ? { hedef: ayni[0], guclu: false } : null;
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
  if (!izinli.has(a)) return null;
  return { hedef: a, guclu: o.duyuruPayi >= 0.8 && o.ilanPayi >= 1 };
}

const AYLAR = ["ocak", "subat", "mart", "nisan", "mayis", "haziran", "temmuz", "agustos", "eylul", "ekim", "kasim", "aralik"];
const AY = `(${AYLAR.join("|")})`;

const gunYap = (g: string, a: number, y: string): string | null => {
  const gun = Number(g);
  if (!(a >= 1 && a <= 12 && gun >= 1 && gun <= 31)) return null;
  return `${y}-${String(a).padStart(2, "0")}-${String(gun).padStart(2, "0")}`;
};
const ayNo = (ad: string) => AYLAR.indexOf(ad) + 1;

export interface MetinTarihleri {
  /** Start days of the date ranges ("07-11 Aralık 2026" -> 2026-12-07) */
  baslangic: Set<string>;
  /** End days of the date ranges, and lone dates: the only ones an old deadline can be */
  bitis: Set<string>;
  /** The new deadline of an extension ("18 Aralık 2026 … kadar uzatılmıştır"), if stated */
  uzatma?: string;
}

/**
 * Dates in a notice's own text. Attachments are left out (ilan.gov.tr puts the whole
 * original announcement after "## Ek:", full of unrelated dates). The text is folded with
 * sadelestir, so "07.12.2026 - 11.12.2026" reads "07 12 2026 11 12 2026".
 */
export function metinTarihleri(metin: string): MetinTarihleri {
  // The notice's own text ends where the first attachment starts; a text that is only an
  // attachment gives no dates (its dates are the original announcement's, exam days and all)
  const govde = metin.split(/(?:^|\n)#{1,3} Ek\b/)[0];
  const s = sadelestir(govde);
  const baslangic = new Set<string>();
  const bitis = new Set<string>();
  const bulunan: { gun: string; bas: number; son: number }[] = [];
  const kapsanan: [number, number][] = [];
  const tara = (re: RegExp, f: (m: RegExpExecArray) => [string | null, string | null]) => {
    for (const m of s.matchAll(re)) {
      const e = m as RegExpExecArray;
      const [a, b] = [e.index, e.index + e[0].length];
      if (kapsanan.some(([x, y]) => a < y && b > x)) continue;
      kapsanan.push([a, b]);
      const [bas, son] = f(e);
      if (bas) baslangic.add(bas);
      if (son) {
        bitis.add(son);
        bulunan.push({ gun: son, bas: a, son: b });
      }
    }
  };
  // Ranges first, so their start day is never taken for a lone date. "X tarihinden Y
  // tarihine kadar uzatılmıştır" is no range: X is the old deadline, so "tarihinden" does
  // not join two dates here
  tara(new RegExp(`\\b(\\d{1,2}) ${AY} (\\d{1,2}) ${AY} (\\d{4})\\b`, "g"), (m) => [gunYap(m[1], ayNo(m[2]), m[5]), gunYap(m[3], ayNo(m[4]), m[5])]);
  tara(new RegExp(`\\b(\\d{1,2}) (\\d{1,2}) ${AY} (\\d{4})\\b`, "g"), (m) => [gunYap(m[1], ayNo(m[3]), m[4]), gunYap(m[2], ayNo(m[3]), m[4])]);
  tara(/\b(\d{1,2}) (\d{1,2}) (\d{4}) (?:ile |ve )?(\d{1,2}) (\d{1,2}) (\d{4})\b/g, (m) => [
    gunYap(m[1], Number(m[2]), m[3]),
    gunYap(m[4], Number(m[5]), m[6]),
  ]);
  tara(new RegExp(`\\b(\\d{1,2}) ${AY} (\\d{4})\\b`, "g"), (m) => [null, gunYap(m[1], ayNo(m[2]), m[3])]);
  tara(/\b(\d{1,2}) (\d{1,2}) (\d{4})\b/g, (m) => [null, gunYap(m[1], Number(m[2]), m[3])]);
  // The new deadline: the last date followed, before any other date and within a short
  // clause, by "… (tarihine) kadar uzatıl…", "… tarihine uzatıl…" or "… olarak uzatıl…".
  // Only when no such date exists, in a text about an extension: a date "olarak
  // belirlenmiş/değiştirilmiş/güncellenmiş" right after "son başvuru (tarihi)" or "başvuru
  // süresi" (an exam day "olarak belirlenmiştir" is not a deadline)
  bulunan.sort((a, b) => a.bas - b.bas);
  const kuyruk = (i: number) => s.slice(bulunan[i].son, Math.min(bulunan[i].son + 60, bulunan[i + 1]?.bas ?? Infinity));
  let uzatma: string | undefined;
  bulunan.forEach((b, i) => {
    if (/kadar uzatil|(?:tarihine|gunune) uzatil|olarak uzatil/.test(kuyruk(i))) uzatma = b.gun;
  });
  if (!uzatma && /uzat/.test(s)) {
    bulunan.forEach((b, i) => {
      const once = s.slice(Math.max(0, b.bas - 40), b.bas);
      if (/olarak (?:belirlen|degistiril|guncellen)/.test(kuyruk(i)) && /(?:son basvuru(?: tarihi)?|basvuru suresi)(?: (?:ise|de|da|olan|yeni))? $/.test(once)) uzatma = b.gun;
    });
  }
  if (uzatma) bitis.delete(uzatma);
  return { baslangic, bitis, ...(uzatma ? { uzatma } : {}) };
}

/** "alim" ~ "alimi" (worker/kaynaklar/takip.ts kelimeUyar) for a word of the ad's title inside the notice text */
const metindeGecer = (kelimeler: string[], metin: string) => {
  const metinKelimeleri = new Set(sadelestir(metin).split(" "));
  return kelimeler.filter((k) => !/\d/.test(k)).some((k) => [...metinKelimeleri].some((m) => kelimeUyar(k, m)));
};

/**
 * The stored ad a bare extension notice ("SÜRE UZATIM İLANI", whose title names nothing)
 * refers to, read from the notice's text. Extensions only: a correction or cancellation
 * names exam and publication days that could be any ad's deadline. The text must state the
 * new deadline; the ad must be of the same institution, published before the notice, end
 * on a day the text names as an end date (not the new one) and earlier than the new one,
 * and share a word of its title with the text. Exactly one of the institution's stored ads
 * (expired ones included) may qualify.
 * "07-11 Aralık 2026 tarihleri arasında başvuruları alınacak olan 4/B sözleşmeli personel
 * alım ilanının başvuru süresi 18 Aralık 2026 … uzatılmıştır" -> the ad ending 2026-12-11.
 */
export function metinHedefi(
  duyuru: { kurum: string; metin: string; tarih?: string | null; tur: TakipTuru },
  adaylar: KayitliIlan[]
): KayitliIlan | null {
  if (duyuru.tur !== "uzatma") return null;
  const kurum = kurumAnahtari(duyuru.kurum);
  if (!kurum || !duyuru.metin) return null;
  const { bitis, uzatma } = metinTarihleri(duyuru.metin);
  if (!bitis.size || !uzatma) return null;
  const govde = duyuru.metin.split(/(?:^|\n)#{1,3} Ek\b/)[0];
  const gun = duyuru.tarih?.slice(0, 10);
  const uyan = adaylar.filter((a) => {
    const son = a.sonBasvuru?.slice(0, 10);
    if (!son || !bitis.has(son) || son >= uzatma || kurumAnahtari(a.kurum) !== kurum) return false;
    if (gun && a.yayin && a.yayin.slice(0, 10) > gun) return false;
    return metindeGecer(anlamliKelimeler(a.baslik, a.kurum), govde);
  });
  return uyan.length === 1 ? uyan[0] : null;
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

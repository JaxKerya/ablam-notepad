// Application deadline from the text of a Turkish public announcement.
//
// ilan.gov.tr gives a structured "Son başvuru Tarihi" for only a minority of its
// personnel ads (67 of 95 open ads had none, 12.12.2026) and the Adalet pages never
// give one: the date is only in the announcement text. Without it an ad looks open
// forever and the "Son günler" reminder never fires.
//
// The wordings seen in the sources:
//   "Başvurular 15.12.2026 - 19.12.2026 tarihleri arasında … alınacaktır"
//   "9-16 Temmuz 2026 tarihleri arasında", "14 Aralık 2026 - 18 Aralık 2026"
//   "… 22/12/2026 tarihine kadar", "15 Aralık'a kadar"
//   "15 Aralık 2026 Salı günü saat 23:59'da sona erecektir"
//   "Son Başvuru Tarihi: 31/12/2026", "Başvuru Başlangıç / Son Başvuru Tarihi" tables
// The same date formats carry exam, interview, result, publication and age-limit
// dates, so a date only counts when an application word is the nearest keyword to
// it and no start or exam wording is attached. A wrong deadline hides an open ad
// (or keeps a closed one), which is worse than none: anything unclear returns null
// and the scoring model's own reading stays in charge.

const AYLAR = ["ocak", "subat", "mart", "nisan", "mayis", "haziran", "temmuz", "agustos", "eylul", "ekim", "kasim", "aralik"];
const AY = AYLAR.join("|");

/** Turkish letters folded to ASCII, one character for one, so match indices stay valid */
const HARF: Record<string, string> = {
  ç: "c", Ç: "c", ğ: "g", Ğ: "g", ı: "i", I: "i", İ: "i", ö: "o", Ö: "o", ş: "s", Ş: "s", ü: "u", Ü: "u",
  â: "a", Â: "a", î: "i", Î: "i", û: "u", Û: "u", "’": "'", "‘": "'", "–": "-", "—": "-",
};
function katlaAyniBoy(metin: string): string {
  let s = "";
  for (const h of metin) {
    const k = HARF[h] ?? h.toLowerCase();
    // A letter whose lower case is two code units (rare) stays as it was
    s += k.length === h.length ? k : h;
  }
  return s;
}

/** One date in the text: numeric "15.12.2026", "15/12/2026", "15-12-2026" or "15 Aralık 2026" */
const TARIH = new RegExp(
  `(?<![\\d./])(?:(\\d{1,2})[./-](\\d{1,2})[./-](20\\d{2})(?![\\d])|(\\d{1,2})\\s*(${AY})(?:'?[a-z]{0,3})?(?:\\s+(20\\d{2}))?(?![\\d]))`,
  "g"
);

/** Application words. "tercih" covers ÖSYM / Adalet placement windows ("Tercihler … alınacaktır") */
const OLUMLU = /basvur|muracaat|tercih/g;
/** Words of other dates: exams, results, publication, age limits, validity, training, start */
const OLUMSUZ =
  /sinav|mulakat|sonuc|ilan tarihi|ilan edil|yayim|yayin tarihi|itiraz|tebli[gk]|egitim|kura\b|itibar|dogum|dogan|mezun|gecerli|goreve baslama|atama|duyurula|eksik belge|belge teslim|evrak teslim/g;

/** "… tarihleri arasında", "… tarihine kadar", "… günü saat 23.59'da sona erecek", "'e kadar" */
const BITIS_KALIBI =
  /^(?:'?[a-z]{0,3})?\s*(?:\([^)]{0,20}\)\s*)?(?:(?:[a-z]+\s+)?gunu\s*,?\s*)?(?:tarih[a-z]*\s+)?(?:(?:saat\s*)?\d{1,2}[.:]\d{2}\s*'?[a-z]{0,3}\s*)?(?:(?:a|e|ya|ye)?\s*kadar|arasinda|sona er|(?:mesai\s+)?bit(?:ecek|er|ir|me|im))/;
/** The start of a window: "… tarihinde başlayıp", "… tarihinden itibaren" */
const BASLANGIC =
  /^(?:'?[a-z]{0,3})?\s*(?:(?:[a-z]+\s+)?gunu\s*,?\s*)?(?:tarih[a-z]*\s+)?(?:(?:saat\s*)?\d{1,2}[.:]\d{2}\s*'?[a-z]{0,3}\s*)?(?:basla|itibaren)/;
/** A range connector right after a date ("15.12.2026 - ", "9-", "14 Aralık ile ") */
const ARALIK_SONRA = /^(?:'?[a-z]{0,3})?\s*(?:[a-z]+\s+gunu\s*)?(?:-|ile|ila)\s*\d/;
/** The end of a range: the text before the date ends in "<date> - " or "<day> - " */
const ARALIK_ONCE = new RegExp(`(?:\\d{1,2}(?:[./-]\\d{1,2}(?:[./-]20\\d{2})?)?|\\d{1,2}\\s*(?:${AY})(?:\\s+20\\d{2})?)(?:\\s+[a-z]+\\s+gunu)?\\s*(?:-|ile|ila)\\s*$`);
/**
 * A bare date as a label's value: "Başvuru tarihi: …", "Başvuru için son gün: …", "son
 * başvuru tarihi olan …", or the next row under such a table header. Only label words may
 * sit between "başvuru" and the date: "Başvurusu kabul edilen adaylar 10.01.2027
 * tarihinde … sınava" is the exam day, not the deadline
 */
const ETIKET_DEGERI =
  /(?:basvur|muracaat|tercih)[a-z]*(?:\s+(?:icin|son|olan|en|gec|tarih[a-z]*|gun[a-z]*|sure[a-z]*|bitis[a-z]*))*\s*[:\-|]?\s*(?:\n[^\n]{0,40})?$/;

interface Aday {
  gun: string;
  /** Distance to the nearest application word */
  uzaklik: number;
  /** 2 = labelled deadline, range end or "… kadar / sona erecek"; 1 = only near "başvuru" */
  guc: number;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})/;

function gecerliGun(y: number, a: number, g: number): string | null {
  const t = new Date(Date.UTC(y, a - 1, g));
  // Date.UTC rolls 31/02 over to March; such a date is a typo, not a deadline
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== a - 1 || t.getUTCDate() !== g) return null;
  return t.toISOString().slice(0, 10);
}

/** The clause a date sits in: back to a sentence end (or two line breaks), forward to the next one */
function cumleSiniri(s: string, bas: number, son: number): { once: string; sonra: string } {
  let b = Math.max(0, bas - 160);
  const onceHam = s.slice(b, bas);
  // A sentence end is ". " after a letter (not "15.12."), ";", or the second line break back:
  // a table row puts "Son Başvuru Tarihi" on the line above its date
  const noktalar = [...onceHam.matchAll(/[a-z)]\.\s|;|!\s|\?\s/g)].map((m) => (m.index ?? 0) + m[0].length);
  const satirlar = [...onceHam.matchAll(/\n/g)].map((m) => m.index ?? 0);
  const kes = Math.max(noktalar.pop() ?? 0, satirlar.length >= 2 ? satirlar[satirlar.length - 2] + 1 : 0);
  b += kes;
  const sonraHam = s.slice(son, son + 120);
  const bitis = sonraHam.search(/[a-z)]\.(\s|$)|;|\n|!|\?/);
  return { once: s.slice(b, bas), sonra: bitis >= 0 ? sonraHam.slice(0, bitis + 1) : sonraHam };
}

/** Distance from the date to the nearest match of `desen` in its clause (before: from the end; after: from the start) */
function enYakin(desen: RegExp, once: string, sonra: string): number {
  let d = Infinity;
  for (const m of once.matchAll(desen)) d = Math.min(d, once.length - (m.index ?? 0) - m[0].length);
  for (const m of sonra.matchAll(desen)) d = Math.min(d, (m.index ?? 0) + 5);
  return d;
}

/**
 * The application deadline of an announcement text as "YYYY-MM-DD", or null when the
 * text does not state one clearly. `yayin` (publication date, ISO) bounds the result to
 * a sane window and supplies the year of "15 Aralık'a kadar".
 */
export function sonBasvuruBul(metin: string, yayin?: string): string | null {
  if (!metin) return null;
  const s = katlaAyniBoy(metin);
  const yayinGunu = yayin?.match(ISO);
  const yayinT = yayinGunu ? Date.UTC(Number(yayinGunu[1]), Number(yayinGunu[2]) - 1, Number(yayinGunu[3])) : null;

  const adaylar: Aday[] = [];
  for (const m of s.matchAll(TARIH)) {
    const bas = m.index ?? 0;
    const son = bas + m[0].length;
    let gun: string | null;
    if (m[1]) gun = gecerliGun(Number(m[3]), Number(m[2]), Number(m[1]));
    else {
      let yil = m[6] ? Number(m[6]) : null;
      const ay = AYLAR.indexOf(m[5]) + 1;
      if (!yil) {
        // "9 Temmuz - 16 Temmuz 2026": the range end carries the year; otherwise the publication year
        const ileri = s.slice(son, son + 40).match(new RegExp(`^\\s*(?:-|ile|ila)\\s*\\d{1,2}\\s*(?:${AY})?\\s*(20\\d{2})`));
        if (ileri) yil = Number(ileri[1]);
        else if (yayinT !== null) {
          const y = new Date(yayinT).getUTCFullYear();
          // A December ad saying "5 Ocak'a kadar" means next January
          yil = Date.UTC(y, ay - 1, Number(m[4])) < yayinT - 30 * 86_400_000 ? y + 1 : y;
        } else continue;
      }
      gun = gecerliGun(yil, ay, Number(m[4]));
    }
    if (!gun) continue;

    const { once, sonra } = cumleSiniri(s, bas, son);
    // The start of a window is never the deadline
    if (ARALIK_SONRA.test(sonra) || BASLANGIC.test(sonra)) continue;
    const olumlu = enYakin(OLUMLU, once, sonra);
    if (olumlu === Infinity) continue;
    const olumsuz = enYakin(OLUMSUZ, once, sonra);
    // "Son başvuru tarihi:" right before the date wins over a farther exam word
    const etiketli = /son\s+(?:basvuru|muracaat)\s*(?:tarihi|gunu)?\s*[:\-]?\s*$/.test(once.slice(-40)) && !/baslangic/.test(once.slice(-40));
    if (!etiketli && olumsuz <= olumlu) continue;
    const aralikSonu = ARALIK_ONCE.test(once);
    const bitisKalibi = BITIS_KALIBI.test(sonra);
    // A bare date near "başvuru" counts only right after a label ("Başvuru tarihi: …") and
    // never after "başlangıç"
    if (!etiketli && !aralikSonu && !bitisKalibi) {
      if (!ETIKET_DEGERI.test(once.slice(-80)) || /baslangic|ilk/.test(once.slice(-40))) continue;
    }
    if (yayinT !== null) {
      const t = Date.parse(gun + "T00:00:00Z");
      // A deadline before publication, or more than four months after it, is some other date
      if (t < yayinT - 3 * 86_400_000 || t > yayinT + 120 * 86_400_000) continue;
    }
    adaylar.push({ gun, uzaklik: olumlu, guc: etiketli || aralikSonu || bitisKalibi ? 2 : 1 });
  }
  if (!adaylar.length) return null;
  const enGuclu = Math.max(...adaylar.map((a) => a.guc));
  const secilen = adaylar.filter((a) => a.guc === enGuclu).sort((a, b) => a.uzaklik - b.uzaklik);
  // Two equally close strong candidates with different dates (two windows, an extension
  // worded like the original): no guess
  if (secilen.length > 1 && secilen[1].uzaklik === secilen[0].uzaklik && secilen[1].gun !== secilen[0].gun) return null;
  return secilen[0].gun;
}

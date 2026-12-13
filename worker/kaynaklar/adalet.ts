// Adalet Bakanlığı collector — reads two directorates' announcement lists:
//   - pgm.adalet.gov.tr (Personel Genel Müdürlüğü): zabıt kâtibi, mübaşir,
//     icra kâtibi and other court staff intakes.
//   - cte.adalet.gov.tr (Ceza ve Tevkifevleri Genel Müdürlüğü): the large
//     contract intakes for prisons (e.g. 5.766 / 3.500 positions), which include
//     büro personeli (ceza infaz kurumu kâtibi) posts open to ön lisans KPSS
//     (P93) candidates. These are published only on cte, never on pgm.
//
// Kamu İlan shows such an intake only while its short application window is
// open; these lists have it on the day of publication and also carry the
// follow-ups a candidate needs (practical exam texts, exam dates, results).
//
// Both sites run the same CMS. /Home/TumHaberler/1 is one server-rendered page
// with the whole archive (pgm: 678 rows back to 2018, 454 KB, measured
// 12.11.2026; cte: 350 rows back to 2019, 237 KB, 09.12.2026): each row is
// <a href='/Home/SayfaDetay/<slug>'>title</a> + <td>d.MM.yyyy</td>. Most rows
// are noise for this profile (hâkim/savcı, in-service promotion exams,
// transfers, news, procurement), so the title filter runs before any detail
// request. Real intakes are rare (a few a year per site); an empty run is the
// normal case. Everything is stored under kaynak "adalet": pgm ids are the bare
// slug (as before the second site was added), cte ids are "cte:<slug>".

import type { HamIlan } from "../../lib/kariyer";
import { sadelestir, sonucaGoreAlimMi } from "../../lib/kariyer";
import { metniToparla } from "./belge";
import { EK_TAVANI, aciklamaKur, ekleriOku, ekSinifi, kisiselListeMi, type Bolum, type EkAdayi, type EkKaydi } from "./ekler";
import { getir, gomuluBelgeAdresleri, metneCevir, nazikBekle, varliklariCoz } from "./http";
import { sonBasvuruBul } from "./tarih";

export interface AdaletSitesi {
  /** Origin, e.g. "https://pgm.adalet.gov.tr" */
  taban: string;
  /** Prefix of kaynakId; "" for pgm so ids stored before cte was added stay valid */
  onEk: string;
  sirket: string;
  /** Hosts whose attachments are read */
  ekSunuculari: string[];
}

export const SITELER: AdaletSitesi[] = [
  { taban: "https://pgm.adalet.gov.tr", onEk: "", sirket: "Adalet Bakanlığı", ekSunuculari: ["pgm.adalet.gov.tr"] },
  {
    taban: "https://cte.adalet.gov.tr",
    onEk: "cte:",
    sirket: "Ceza ve Tevkifevleri Genel Müdürlüğü",
    // Some cte intakes link their documents on the ministry's rayp host
    ekSunuculari: ["cte.adalet.gov.tr", "rayp.adalet.gov.tr"],
  },
];

export interface AdaletSecenekleri {
  bilinenKimlikler?: Set<string>;
  /** Announcements older than this are ignored */
  enEskiGun?: number;
  /** Detail pages fetched per site per run */
  detaySiniri?: number;
  /** For tests: sites to read (default: SITELER) */
  siteler?: AdaletSitesi[];
  /** For tests: fixed "today" */
  bugun?: Date;
  log?: (mesaj: string) => void;
}

export interface AdaletSatiri {
  /** Site prefix + URL slug; the slug is the site's own stable id of the announcement */
  kimlik: string;
  baslik: string;
  url: string;
  tarih: Date | null;
}

/**
 * Titles (after sade()) that are never an outside intake for this profile, even
 * when they contain "alım" or "sınav": judges and prosecutors, promotion and
 * title-change exams for existing staff, transfers, the bar-entry exam, expert
 * theses, news items. Decided from the real 2024-2026 titles (12.11.2026).
 * The last three are staff-only rows that pass ALIM on "sözleşmeli"/"kâtip"
 * alone: "Sözleşmeli Personelin Karşılıklı Yer Değiştirme Sonuçları",
 * "Sözleşmeli Personelin Kadroya Geçiş İşlemleri", "İcra Kâtipleri Arasından …
 * İcra Müdür Yardımcılığına Geçiş Yazılı Sınav Sonuçları".
 * cte adds procurement rows that pass ALIM on "alımı" ("Elektronik İzleme
 * Sistemi Hizmet Alımı", "... Zeyilname") and staff news ("Dereceye
 * Yükseltilme İmkânı"); checked against all 350 cte titles (09.12.2026).
 */
const GURULTU =
  /\bhakim|\bsavci|gorevde yukselme|unvan degisikligi|\bgys\b|\buds\b|\bnakil\b|\betik\b|hukuk mesleklerine|idari yargi on sinavi|adalet uzman|\btez|tetkik|kadastro|cubbe|toplanti|toren|gorevlendirilmesi|yer degis|kadroya gecis|yardimciligina gecis|hizmeti? alim|zeyilname|\bihale|yukseltilme/;

/**
 * What makes a row recruitment-related. A bare "ilan" or "sınav" is not enough:
 * "İsteğe Bağlı Nakil Çalışması İlanı" and "Hukuk Mesleklerine Giriş Sınavı
 * İlanı" would pass. "alim" also covers "alımı" and "alım ilanı".
 */
const ALIM =
  /\balim|\bsozlesmeli\b|zabit katib|icra katib|mubasir|hizmetli|destek personeli|koruma ve guvenlik|infaz ve koruma|\bkatip|\bkatib/;

/**
 * Follow-ups of an earlier intake: useful news, not a new opening. Besides
 * results, objections and exam texts/places/dates, the archive has (checked
 * against all 678 titles, 12.11.2026) documents asked from winners ("İstenilecek
 * Belgeler", "İstenilen Belgeler"), placement of reserves ("Yedek Olarak
 * Belirlenen", "Yerleştirmeye Hak Kazanan"), "Ek Duyuru", evaluation criteria
 * and the height-weight measurement notices. "Ek İlan" is deliberately left
 * out: it can add positions, and calling a real opening a follow-up costs more
 * than the opposite mistake.
 * cte words its follow-ups differently (checked against all 350 cte titles,
 * 09.12.2026): "Tercih Yerleri", "Tercih Süresinin Uzatılması", "Uygulama
 * Metinlerine İlişkin", "Sözlü Sınava Katılacak Adaylara", "Sözlü Sınav ve
 * Mülakat", "Kayıt İşlemleri". A new intake title never names the oral exam or
 * the placement preferences.
 */
const TAKIP =
  /sonuc|itiraz|sinavi? metin|uygulama metin|sinav yer|sinav tarih|sinava iliskin|sozlu sinav|mulakat|katilacak|gireceklere|erteleme|ertelenmesi|iptal|duzeltme|istenile(cek|n) belge|\byedek|yerlestirme|\btercih|kayit islemleri|ek duyuru|degerlendirme kriter|boy ve kilo|boy kilo/;

/** sadelestir() turns "â" into a space ("kâtibi" -> "k tibi", "hâkim" -> "h kim"); fold the circumflex letters first */
function sade(metin: string): string {
  return sadelestir(metin.replace(/[âÂ]/g, "a").replace(/[îÎ]/g, "i").replace(/[ûÛ]/g, "u"));
}

export function alimDuyurusuMu(baslik: string): boolean {
  const s = sade(baslik);
  return !GURULTU.test(s) && ALIM.test(s);
}

/**
 * The page editor writes circumflex letters and typographic punctuation as
 * named entities ("K&acirc;tibi", "Kanunu&rsquo;nun", "898&ndash;919"), which
 * the shared varliklariCoz() table does not know
 */
const EK_VARLIKLAR: Record<string, string> = {
  acirc: "â", Acirc: "Â", icirc: "î", Icirc: "Î", ucirc: "û", Ucirc: "Û",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…",
};
function ekVarliklariCoz(html: string): string {
  return html.replace(/&([a-z]+);/gi, (m, ad) => EK_VARLIKLAR[ad] ?? m);
}

/** "ilan" = a new intake, "takip" = result / exam information of an earlier one */
export function duyuruTuru(baslik: string): "ilan" | "takip" {
  // "KPSS (B) Sonuçlarına Göre Memur Alımı": its only "sonuç" is the ranking basis
  // (lib/kariyer.ts sonucaGoreAlimMi), which must not count as a result word below
  const s = sonucaGoreAlimMi(baslik) ? sade(baslik).replace(/sonuc/g, " ") : sade(baslik);
  // The shared candidate-list names (ekler.ts) add call-ups and rankings that TAKIP does
  // not word ("Çağrılan Adaylar", "Başarı Listesi", "Hak Kazananlar", "Kura Çekimi")
  return TAKIP.test(s) || kisiselListeMi(baslik) || /cagrilan|hak kazan|\bkura\b|kesin kayit/.test(s) ? "takip" : "ilan";
}

/** "4.11.2026" -> Date (UTC midnight) */
function tarihCoz(metin: string): Date | null {
  const m = metin.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (!m) return null;
  const t = new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])));
  return isNaN(t.getTime()) ? null : t;
}

/** Every row of the announcement table, in page order (newest first) */
export function listeyiAyikla(html: string, site: AdaletSitesi = SITELER[0]): AdaletSatiri[] {
  // The side menu also links SayfaDetay pages; only the table rows are announcements
  const tablo = html.slice(Math.max(0, html.indexOf('id="example"')));
  const desen =
    /<a[^>]*href=['"]\/Home\/SayfaDetay\/([^'"]+)['"][^>]*>([\s\S]*?)<\/a>\s*<\/td>\s*<td[^>]*>\s*(\d{1,2}\.\d{1,2}\.\d{4})?\s*<\/td>/g;
  const satirlar: AdaletSatiri[] = [];
  const gorulen = new Set<string>();
  for (const m of tablo.matchAll(desen)) {
    // The raw slug is the id (unchanged since pgm ids were first stored)
    const slug = m[1].trim();
    const kimlik = site.onEk + slug;
    if (gorulen.has(kimlik)) continue;
    gorulen.add(kimlik);
    // Titles arrive with mixed numeric entities ("S&#246;zleşmeli")
    const baslik = metneCevir(ekVarliklariCoz(m[2])).replace(/\s+/g, " ").trim();
    if (!baslik) continue;
    satirlar.push({
      kimlik,
      baslik,
      // A few slugs carry entities ("334-S&#246;zleşmeli-…"); the browser decodes them in the href
      url: `${site.taban}/Home/SayfaDetay/${encodeURIComponent(varliklariCoz(slug))}`,
      tarih: m[3] ? tarihCoz(m[3]) : null,
    });
  }
  return satirlar;
}

/**
 * Body text and attachments (PDF, Word, RTF, Excel) of a detail page.
 * sonucFormu: the page has the T.C.-number + captcha result query, i.e. it is a
 * result notice whatever its title says.
 */
export function detayiAyikla(
  html: string,
  site: AdaletSitesi = SITELER[0]
): { metin: string; ekler: { ad: string; url: string }[]; sonucFormu: boolean } {
  const sonucFormu = /id=["']sorgualan["']|\/Home\/CaptchaImage/i.test(html);
  const bas = html.indexOf('class="icerik-yazi"');
  if (bas < 0) return { metin: "", ekler: [], sonucFormu };
  // The right-hand column ("Son Duyurular") follows the content; never read past it.
  // Cut at its tag's "<" so no half tag ("<div") leaks into the text.
  const sagSutun = html.indexOf('class="orta-sag"', bas);
  const icerik = html.slice(bas, sagSutun > 0 ? html.lastIndexOf("<", sagSutun) : undefined);
  // The body ends where the attachment box (pgm: haber-galeri, cte: document-baslik)
  // or the result-query form (T.C. no + captcha) starts
  const son = [
    icerik.indexOf('class="haber-galeri"'),
    icerik.indexOf('class="document-baslik"'),
    icerik.indexOf('id="sorgualan"'),
  ].filter((i) => i > 0);
  // The markers sit inside an opening <div …>; cut at that tag's "<" so no half tag leaks into the text
  const bitis = son.length ? icerik.lastIndexOf("<", Math.min(...son)) : icerik.length;
  const govde = ekVarliklariCoz(icerik.slice(icerik.indexOf(">") + 1, bitis));

  const ekler: { ad: string; url: string }[] = [];
  // pgm puts an empty icon link (href="/") before each file; only links ending in a file extension count.
  // Every document type ekleriOku knows: the ones it cannot read (archives, slides) are
  // recorded as not read instead of vanishing. Image links are left out: on these news
  // pages a picture is the news photo, and each would mark the ad as partly unread
  for (const m of icerik.matchAll(/<a[^>]*href="([^"]+\.(?:pdf|docx?|rtf|xlsx?|odt|ods|zip|rar|7z|pptx?))"[^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      // File names contain spaces, Turkish letters and entities ("Ek-1 &#220;nvan, sayı….pdf")
      const url = new URL(varliklariCoz(m[1]), site.taban);
      if (!site.ekSunuculari.includes(url.hostname)) continue;
      const ad = metneCevir(ekVarliklariCoz(m[2])).replace(/\s+/g, " ").trim();
      if (!ekler.some((e) => e.url === url.href)) ekler.push({ ad: ad || "Ek", url: url.href });
    } catch {
      // A malformed link is not worth losing the announcement for
    }
  }
  // A document embedded in the body (<iframe>/<embed>/<object>) is an attachment too; only
  // one on another host stays out, and then the text keeps metneCevir's "not read" line
  let gomuluHepsi = true;
  for (const adres of gomuluBelgeAdresleri(govde, site.taban)) {
    const url = new URL(adres);
    if (!site.ekSunuculari.includes(url.hostname)) {
      gomuluHepsi = false;
      continue;
    }
    if (!ekler.some((e) => e.url === url.href)) ekler.push({ ad: gomuluAdi(url), url: url.href });
  }
  return { metin: metniToparla(metneCevir(govde, { gomuluBelgeNotu: !gomuluHepsi })), ekler, sonucFormu };
}

/** File name of an embedded document's address, for ekSinifi ("Ek-1 Kadro.pdf") */
function gomuluAdi(url: URL): string {
  const son = url.pathname.split("/").pop() ?? "";
  try {
    return decodeURIComponent(son) || "Sayfaya gömülü belge";
  } catch {
    return son || "Sayfaya gömülü belge";
  }
}

/** Folded name of an attachment: link text plus the file name without its upload timestamp */
function ekAdiSade(e: { ad: string; url: string }): string {
  let dosya = "";
  try {
    dosya = decodeURIComponent(new URL(e.url).pathname.split("/").pop() ?? "")
      .replace(/^\d+/, "")
      .replace(/\.[a-z]{2,4}$/i, "");
  } catch {
    // The link text alone is enough
  }
  return sade(e.ad === "Ek" ? dosya : `${e.ad} ${dosya}`);
}

/** "EK-1-A", "Ek-1/F", "EK-1B": one title's share of the main Ek-1 table */
const ALT_LISTE = /^ek ?1 ?[a-z]\b/;
/** The main table: a plain "Ek-1 …" or "Ünvan, sayı, yer ve kontenjan bilgileri" */
const ANA_EK1 = /^ek ?1\b|unvan sayi yer ve kontenjan/;

/**
 * Candidates for ekleriOku with this site's own knowledge. Excel files are classed by
 * their NAME like every other file (ekSinifi in ekleriOku): the ones measured were blank
 * forms (Personel Bilgi Formu), but a position or requirement table may come as Excel
 * too, and by extension alone it was never read. When a main Ek-1 exists, the per-title
 * sub-lists (pgm 2026 taşra: Ek-1 plus EK-1-A…L, 12 files whose rows all appear
 * in Ek-1) are returned apart and not downloaded: read as "diger" after Ek-1 they
 * took the remaining 5 downloads and, in the 24k window, squeezed the main
 * 56k-character table to 5.4k behind 5.5k of repeated rows (dry run 10.12.2026).
 */
export function ekAdaylari(ekler: { ad: string; url: string }[]): { adaylar: EkAdayi[]; altListeler: { ad: string; url: string }[] } {
  const adlar = ekler.map(ekAdiSade);
  const anaEk1Var = adlar.some((a) => ANA_EK1.test(a) && !ALT_LISTE.test(a) && ekSinifi(a) !== "form");
  const adaylar: EkAdayi[] = [];
  const altListeler: { ad: string; url: string }[] = [];
  ekler.forEach((e, i) => {
    if (anaEk1Var && ALT_LISTE.test(adlar[i])) altListeler.push(e);
    else adaylar.push(e);
  });
  return { adaylar, altListeler };
}

/**
 * Attachment line of a follow-up notice, which is never downloaded: names only,
 * and personal-data lists (results, candidates) only as a count
 */
function takipEkSatiri(ekler: { ad: string; url: string }[]): string {
  const kisisel = ekler.filter((e) => ekSinifi(ekAdiSade(e)) === "kisisel").length;
  const parcalar = ekler.filter((e) => ekSinifi(ekAdiSade(e)) !== "kisisel").map((e) => e.ad);
  if (kisisel) parcalar.push(`${kisisel} sonuç/aday listesi`);
  return parcalar.length ? `Ekler: ${parcalar.join("; ")}` : "";
}

const TAKIP_NOTU =
  "Not: Bu duyuru yeni bir alım ilanı değildir; daha önce açılmış bir alımın takip duyurusudur (sonuç, itiraz, sınav bilgisi, tercih ya da kazananlardan istenen belgeler).";

export async function adaletTara(secenekler: AdaletSecenekleri = {}): Promise<{ ilanlar: HamIlan[]; gorulen: number; uyari?: string }> {
  const siteler = secenekler.siteler ?? SITELER;
  const log = secenekler.log ?? (() => {});

  const ilanlar: HamIlan[] = [];
  let gorulen = 0;
  const hatalar: string[] = [];
  for (const [i, site] of siteler.entries()) {
    // Same pacing between the two list pages as between detail requests
    if (i > 0) await nazikBekle();
    try {
      const sonuc = await siteyiTara(site, secenekler, log);
      ilanlar.push(...sonuc.ilanlar);
      gorulen += sonuc.gorulen;
    } catch (e) {
      // One broken site must not hide the other's intakes
      const ad = new URL(site.taban).hostname;
      hatalar.push(`${ad}: ${(e as Error).message}`);
      log(`Adalet: ${ad} okunamadı: ${(e as Error).message}`);
    }
  }
  // Only a total failure reaches the caller, so the source-breakage alert still fires; a
  // single broken site is reported as a warning on the scan row (sources panel) instead
  if (hatalar.length === siteler.length) throw new Error(hatalar.join(" | "));
  return { ilanlar, gorulen, ...(hatalar.length ? { uyari: `${hatalar.length}/${siteler.length} site okunamadı: ${hatalar.join(" | ")}` } : {}) };
}

async function siteyiTara(
  site: AdaletSitesi,
  secenekler: AdaletSecenekleri,
  log: (mesaj: string) => void
): Promise<{ ilanlar: HamIlan[]; gorulen: number }> {
  const { bilinenKimlikler = new Set<string>(), enEskiGun = 60, detaySiniri = 8 } = secenekler;
  const bugun = secenekler.bugun ?? new Date();
  const ad = new URL(site.taban).hostname;

  const satirlar = listeyiAyikla(await (await getir(`${site.taban}/Home/TumHaberler/1`, {}, 60_000)).text(), site);
  if (!satirlar.length) throw new Error("duyuru listesinde satır yok (yapı değişmiş olabilir)");

  const sinir = bugun.getTime() - enEskiGun * 86_400_000;
  // A row without a date cannot be placed in the window; the archive goes back to 2018, so it is skipped
  const yeni = satirlar.filter((s) => s.tarih && s.tarih.getTime() >= sinir);
  const uygun = yeni.filter((s) => alimDuyurusuMu(s.baslik));

  const ilanlar: HamIlan[] = [];
  let atlanan = 0;
  for (const s of uygun) {
    if (bilinenKimlikler.has(s.kimlik)) continue;
    // Failed rows count too: a site that is down must not get one request per matching row
    if (ilanlar.length + atlanan >= detaySiniri) break;

    const tur = duyuruTuru(s.baslik);
    let d: ReturnType<typeof detayiAyikla>;
    try {
      await nazikBekle();
      d = detayiAyikla(await (await getir(s.url)).text(), site);
    } catch (e) {
      // Once a row is stored its id lands in bilinenKimlikler and the detail is
      // never requested again, so a timeout here would leave a rare intake with
      // a title-only score for good. Leaving the row out makes the next run retry it.
      log(`Adalet: detay okunamadı, sonraki taramada yeniden denenecek (${s.kimlik}): ${(e as Error).message}`);
      atlanan++;
      continue;
    }

    const bolumler: Bolum[] = [
      // The scoring model must not treat a result notice as an open position
      ...(tur === "takip" ? [{ metin: TAKIP_NOTU, oncelik: 0, tavan: 1_000 }] : []),
      // The page is the announcement, kept whole (was 12k, then 60k with a 20k floor): the
      // class cap is the technical safety ceiling
      { metin: d.metin, oncelik: 10, tavan: EK_TAVANI.ilan },
    ];
    let ozetSatiri = "";
    let ekKaydi: EkKaydi[] = [];
    let ekMetinleri: string[] = [];
    if (tur === "takip" || d.sonucFormu) {
      // Follow-ups are never downloaded: they can name candidates, and "Uygulama
      // Metinleri" alone links 31 PDFs. Their names are listed only.
      ozetSatiri = takipEkSatiri(d.ekler);
    } else if (d.ekler.length) {
      // Every intake, whatever its page length: the Ek-1 position tables and cte's
      // "Özel Şartlar" (KPSS score type, education) are only in the attachments. They are
      // read whole (Ek-1 was cut at 8k, then 60k: 56k measured, with İstanbul/İzmir at
      // its end); file, scan and time limits are ekleriOku's safety-ceiling defaults
      const { adaylar, altListeler } = ekAdaylari(d.ekler);
      const sonuc = await ekleriOku(adaylar, { etiket: `Adalet (${s.kimlik})`, log, taban: site.taban });
      bolumler.push(...sonuc.bolumler);
      ekMetinleri = sonuc.bolumler.map((b) => b.metin);
      ozetSatiri = sonuc.ozetSatiri;
      if (altListeler.length) {
        const not = `${altListeler.length} unvan alt listesi okunmadı (satırları Ek-1'de)`;
        ozetSatiri = ozetSatiri ? `${ozetSatiri}; ${not}` : `Ekler: ${not}`;
      }
      const altKayit = altListeler.map((e): EkKaydi => ({ ad: e.ad, url: e.url, sinif: "diger", durum: "atlandi", neden: "Ek-1 alt listesi" }));
      ekKaydi = [...sonuc.kayit, ...altKayit];
    }
    const aciklama = aciklamaKur(bolumler, ozetSatiri);
    // The site gives no deadline field: it is read from the page, else from the files
    // ("Başvurular … tarihleri arasında"). A follow-up notice has no window of its own;
    // its ham.tur 'takip' closes it downstream.
    const yayin = s.tarih?.toISOString();
    const sonBasvuru =
      tur === "takip" || d.sonucFormu
        ? null
        : (sonBasvuruBul(d.metin, yayin) ?? ekMetinleri.map((m) => sonBasvuruBul(m, yayin)).find(Boolean) ?? null);

    ilanlar.push({
      kaynak: "adalet",
      kaynakId: s.kimlik,
      baslik: s.baslik,
      sirket: site.sirket,
      aciklama: aciklama || undefined,
      url: s.url,
      yayinTarihi: yayin,
      ...(sonBasvuru ? { sonBasvuru } : {}),
      ham: { kimlik: s.kimlik, tur, ekSayisi: d.ekler.length, ekler: ekKaydi, ekSurumu: 4, ...(sonBasvuru ? { sonBasvuruKaynagi: "metin" } : {}) },
    });
  }

  log(
    `Adalet (${ad}): ${satirlar.length} duyuru, son ${enEskiGun} günde ${yeni.length}, alımla ilgili ${uygun.length}` +
      (atlanan ? `, detayı okunamayan ${atlanan}` : "")
  );
  return { ilanlar, gorulen: yeni.length };
}

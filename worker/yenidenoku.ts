// Daily second look at announcements whose text could not be read.
//
// A collector fetches an ad's detail once: after that its id is "known" and the page is
// never opened again. When that one fetch failed (a timeout, a firewall refusal, a scan
// Claude could not read), the ad stayed a title for good and was scored blind. Eight open
// ads were in that state on 10.12.2026.
//
// No separate scan is made: for the ads picked here the source's own run is told they are
// not known yet, so it reads them with its usual rules and pacing (kaynagiKos in ana.ts).
// A better text replaces the stored one and the ad is flagged for re-scoring.
//
// Since 12.12.2026 an open ad is also read once more when its text was made under the old,
// tighter limits (OKUMA_SURUMU): we had cut text we had already downloaded (a 17.8k
// requirements PDF to 10k, ilan.gov.tr pages to 24k or 12k with no marker). Later the same
// day every content cut was removed (only a ~1M-character safety ceiling is left), so texts
// stored under the 60k window are read once more too.
//
// Since 13.12.2026 a re-read may also move the deadline, but only to a LATER date (an
// extension); and ilan.gov.tr, whose list gives no deadline, has its open ads due within
// two days read once more a day just for that (sonGunIcin).
//
// Since 13.12.2026 Kariyer Kapısı reads the institution's page of an external-link ad
// (ilanTipi 2, kaynaklar/kurumsayfasi.ts). Such ads stored before hold only the
// "İlan metni kurum sitesinde: <link>" line; they are read once more (kurumSayfasiBekliyor)
// even when their daily tries are spent.
//
// Since 15.12.2026 a file lost to the reading route itself (no credit, a rejected key, 429,
// 5xx; belge.ts OKUMA_SERVISI_NEDENI) is told apart from an unreadable one: it is read
// again within hours, not the next day, and the try is not counted. On 14-15.12.2026 the
// plan credit ran out and 17 scans were left to the daily retry; six of them closed the
// same day without ever being read.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  duyuruEngeli,
  ISKUR_KAMU_ISARETI,
  ISKUR_KURUM_DISI_NOTU,
  KURUM_SITESI_NOTU,
  metniOkunmadiMi,
  type FiltreProfili,
  type HamIlan,
  type Kaynak,
} from "../lib/kariyer";
import { claudeYoluAcikMi } from "../lib/ai-anthropic";
import { kaynakTarihi } from "./degerlendir";
import { OKUMA_SERVISI_NEDENI, sonGorselServisArizasi } from "./kaynaklar/belge";
import { dahaGecTarih, takipBirlestir, takipKimlikleri, takipNotlari } from "./takip";

/**
 * Sources that read an announcement's own page or file; the others carry their text in the
 * list. Each reads an ad again once its id is left out of bilinenKimlikler: İŞKUR opens the
 * detail page of any unknown ad its Kamu search lists, ÖSYM and the Polis Akademisi (POMEM)
 * the page of any unknown notice in their 45-day window.
 */
const KAYNAKLAR = new Set<Kaynak>(["kamuilan", "iskurkamu", "iskurkurumdisi", "yerelyonetim", "kariyerkapisi", "ilangov", "adalet", "osym", "pomem", "iskur"]);

const SAAT = 3_600_000;
/** "Every day", with slack so that a run a little earlier than yesterday's still counts */
const ARA_SAAT = 20;
/** After a week of daily tries the file is not going to become readable */
const EN_COK_DENEME = 7;
/**
 * Per source and run: retries share the source's detail limit with new ads. 15 (was 5) so
 * the backlog of texts cut under the old limits clears within a day of hourly runs
 */
const EN_COK_ILAN = 15;
/** Hours before a file lost to the reading route is tried again (the file itself was never judged) */
const SERVIS_ARA_SAAT = 2;
/**
 * While the route failed within the last SERVIS_YOKLAMA_SAAT hours, only this many such
 * files per source and run probe it: an outage of days must not download every file from
 * the sites again every two hours
 */
const SERVIS_YOKLAMA = 2;
const SERVIS_YOKLAMA_SAAT = 6;
/**
 * Uncounted tries per ad. Past it the ad is an ordinary unread one again (daily, counted):
 * an ad the source no longer lists, or a file the firewall keeps refusing, must not be
 * picked every two hours until its deadline, nor hold the probe places for good
 */
const EN_COK_SERVIS_DENEMESI = 12;
/**
 * Reading rules the stored texts were made under. 2 = 12.12.2026: 60k model window, 150k
 * stored, per-class caps 60k/40k/40k/12k/8k, table-aware HTML and DOCX text. 3 = 12.12.2026
 * later: no content cut (one ~1M-character safety ceiling), 40 files and 20 scans per ad,
 * forms/regulations and XLSX read, spreadsheets taken by the sources. An open ad read under
 * older rules is read once more (eskiKuralliMi); raise this with the next change that makes
 * old texts worth reading again.
 */
const OKUMA_SURUMU = 3;
/** Tries for a re-read under new rules: a source whose detail limit is full this run gets the ad another day */
const EN_COK_SURUM_DENEMESI = 3;
/** Stored lengths of the old caps (ilanMetni 12k, the 24k page and window cut, the 30k store) */
const ESKI_SINIRLAR = new Set([12_000, 24_000, 30_000]);
/** The marker every cut leaves (worker/kaynaklar/ekler.ts kes) */
const KISALTMA_IZI = /karakter kısaltıldı\]/;
/** Below this the text is a title echo or a note, not an announcement */
const KISA_METIN = 400;
/**
 * Sources whose list rows carry no deadline: their open ads due within this many days are
 * read once more a day so that an extension is seen (the others report it from the list,
 * worker/takip.ts sonGunleriUzat)
 */
const SON_GUN_KAYNAKLARI = new Set<Kaynak>(["ilangov"]);
const SON_GUN_PENCERESI = 2;
const gunEkle = (gun: string, n: number) => new Date(Date.parse(`${gun}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Notes the collectors write when the ad's own file could not be read (kamuilan.ts,
 * iskurkamu.ts). "[Dikkat: … Duyurunun metni okunamadı" is about another notice of the
 * institution and does not make the ad itself unread.
 */
const OKUNAMADI_NOTU = /\[İlanın [^\]]*(?:metni okunamadı|dosyası okunamadı|indirilemedi; yalnız)/;
/** No file to read; when one is added İŞKUR Kamu lists the ad under another id */
const DOSYASIZ = "[İlanın dosyası yok;";
/**
 * İŞKUR Kamu's file over its 100 MB safety ceiling (iskurkamu.ts TAVAN_NOTU): the ceiling
 * is deterministic, a daily retry would bring the same file over for nothing
 */
const TAVAN_USTU = "[İlanın dosyası güvenlik tavanının";

/** An attachment that may be readable another day: not a size or format problem */
function iyilesebilirEk(e: { durum?: string; tur?: string; neden?: string } | null): boolean {
  if (!e) return false;
  if (e.durum === "indirilemedi" || e.durum === "taranmis" || e.durum === "bos") return true;
  // "sinir" (a per-ad safety ceiling of ekleriOku) and an unsupported XLSX are not retried
  // here: under ekSurumu 4 both are deterministic and would come out the same every day;
  // older texts with them are read once more through eskiKuralliMi (yeniKuralOkurMu).
  // A maintenance or refusal page served instead of the file
  // "buyuk" is not retried: belge.ts gives it only over the 100 MiB text-path ceiling or for a
  // scan pdf.js cannot split into pages, both deterministic (big PDFs are split, 12.12.2026)
  return e.durum === "desteklenmiyor" && e.tur === "html";
}

/**
 * An attachment of a text stored under ekSurumu 3 (60k window) that the current rules read:
 * one left out by a limit, in a format not read then, too large then, or a form/regulation,
 * which were only listed. Personal-data lists ('kisisel') never count: they are not read.
 */
function yeniKuralOkurMu(e: { durum?: string; sinif?: string; neden?: string } | null): boolean {
  if (!e || e.sinif === "kisisel") return false;
  if (e.durum === "sinir" || e.durum === "desteklenmiyor" || e.durum === "buyuk") return true;
  if (e.durum !== "atlandi") return false;
  // İŞKUR Kamu skipped spreadsheet files by extension ("desteklenmeyen uzantı")
  return e.sinif === "form" || e.sinif === "mevzuat" || /uzant/.test(e.neden ?? "");
}

type EkIzi = { durum?: unknown; neden?: unknown; url?: unknown; ad?: unknown } | null;
/** Records of the ad's files that were lost to the reading route, not to the file itself */
function servisArizaliEkler(ham: unknown): NonNullable<EkIzi>[] {
  const ekler = (ham as { ekler?: unknown } | null | undefined)?.ekler;
  if (!Array.isArray(ekler)) return [];
  return (ekler as EkIzi[]).filter(
    (k): k is NonNullable<EkIzi> => k?.durum === "taranmis" && typeof k.neden === "string" && k.neden.startsWith(OKUMA_SERVISI_NEDENI)
  );
}
/** True when a file of the ad was lost to the reading route, not to the file itself */
export const servisArizaliMi = (ham: unknown): boolean => servisArizaliEkler(ham).length > 0;

/** Files of each source still waiting for the reading route after its last pass (worker/ana.ts keeps the scan's warning on) */
const bekleyenServis = new Map<Kaynak, number>();
export const servisBekleyen = (kaynak: Kaynak): number => bekleyenServis.get(kaynak) ?? 0;

interface TekrarSatiri {
  id: string;
  kaynak_id: string;
  baslik: string;
  aciklama: string | null;
  son_basvuru: string | null;
  gorulme: string;
  ham: Record<string, unknown> | null;
  /** Picked because it was read under older rules (not because its text is missing) */
  surumIcin?: boolean;
  /** Picked only to see whether its near deadline was extended; the text is left as it is */
  sonGunIcin?: boolean;
}

/** True when the stored (or freshly read) text does not stand for the whole announcement */
export function metniEksikMi(kaynak: Kaynak, aciklama: string | null | undefined, ham: unknown): boolean {
  // İŞKUR Kurum Dışı puts its application note above the announcement text
  const metin = (aciklama ?? "").trim().replace(ISKUR_KURUM_DISI_NOTU, "").trim();
  if (metin.startsWith(DOSYASIZ) || metin.startsWith(TAVAN_USTU)) return false;
  const h = (ham ?? {}) as { ekler?: unknown; ekSayisi?: unknown; detayEksik?: unknown; disSayfa?: { durum?: unknown } | null };
  // Kariyer Kapısı external-link ad whose institution page was not read. Not retried when
  // the link is not on an official host or the notice is a results/follow-up one: the
  // collector never opens those, a retry would read nothing more
  if (kaynak === "kariyerkapisi" && metin.includes(KURUM_SITESI_NOTU)) {
    return h.disSayfa?.durum !== "resmiDegil" && h.disSayfa?.durum !== "takip";
  }
  if (metin.length < KISA_METIN || OKUNAMADI_NOTU.test(metin)) return true;
  // Yerel Yönetimler: the page is a one-paragraph summary, the announcement is the attachment
  if (kaynak === "yerelyonetim" && h.ekSayisi === 0) return true;
  // Kariyer Kapısı: stored after its preview or position request kept failing (kariyerkapisi.ts)
  if (kaynak === "kariyerkapisi" && h.detayEksik) return true;
  return Array.isArray(h.ekler) && h.ekler.some(iyilesebilirEk);
}

/**
 * True when the stored text was made under older reading rules and the source would now
 * keep more of it: a text cut by a cap (with the marker, or ending exactly at an old cap
 * without one), an attachment left out by a limit or in a format not read then, or an
 * ilan.gov.tr ad stored before its attachments were read at all (no ekSurumu).
 */
export function eskiKuralliMi(kaynak: Kaynak, aciklama: string | null | undefined, ham: unknown): boolean {
  const h = (ham ?? {}) as { ekler?: unknown; ekSurumu?: unknown };
  // ekSurumu 4 = collected with no content cut (12.12.2026): only the safety ceiling, and
  // that cut is logged as GUVENLIK_TAVANI; reading again would cut the same way
  const surum = Number(h.ekSurumu);
  if (surum >= 4) return false;
  const metin = aciklama ?? "";
  if (KISALTMA_IZI.test(metin)) return true;
  if (surum === 3) {
    // Collected under the 60k window: read again when something was cut or left out
    // that is read now. Kariyer Kapısı always: its position block, quota lists and
    // general-conditions text are built differently now. ilan.gov.tr and Yerel Yönetimler
    // always too: files they take now (ilan.gov.tr's documents on other official hosts,
    // Yerel Yönetimler's spreadsheets and ODF files) were not even candidates then, so
    // ham.ekler holds no trace of them
    if (kaynak === "kariyerkapisi" || kaynak === "ilangov" || kaynak === "yerelyonetim") return true;
    return Array.isArray(h.ekler) && h.ekler.some(yeniKuralOkurMu);
  }
  if (ESKI_SINIRLAR.has(metin.length) || ESKI_SINIRLAR.has(metin.trim().length)) return true;
  if (kaynak === "ilangov" && h.ekSurumu == null) return true;
  // Kariyer Kapısı used to merge a position's own text into the qualifications PDF and cut it
  // there (Tarım ve Orman 128) even when no marker survived
  if (kaynak === "kariyerkapisi") return true;
  // Older texts: an attachment the current rules read (the limits and formats changed)
  return Array.isArray(h.ekler) && h.ekler.some(yeniKuralOkurMu);
}

/** Kariyer Kapısı's two requests can fail one by one; a text without its positions must not replace one with them */
const pozisyonSayisi = (ham: unknown) => Number((ham as { pozisyonSayisi?: unknown } | null)?.pozisyonSayisi) || 0;

const denemeler = (ham: TekrarSatiri["ham"]) =>
  (ham?.yenidenOkuma ?? {}) as { sayi?: number; son?: string; surum?: number; surumSayi?: number; disSayfaSayi?: number; servisSayi?: number };

/**
 * Kariyer Kapısı external-link ad (ilanTipi 2) stored before the collector read the
 * institution's page (no ham.disSayfa, only the KURUM_SITESI_NOTU line): due for a read
 * under the new rule, up to EN_COK_SURUM_DENEMESI times, counted apart from the daily
 * tries (which a week of title-only retries may have spent). The re-read stores
 * ham.disSayfa, so once it went through the ad is not picked for this again.
 */
const kurumSayfasiBekliyor = (kaynak: Kaynak, r: TekrarSatiri) =>
  kaynak === "kariyerkapisi" &&
  Number(r.ham?.ilanTipi) === 2 &&
  r.ham?.disSayfa === undefined &&
  (r.aciklama ?? "").includes(KURUM_SITESI_NOTU) &&
  (denemeler(r.ham).disSayfaSayi ?? 0) < EN_COK_SURUM_DENEMESI;

/** Due for one read under the current rules: not yet read under them, tries left */
const surumuEski = (kaynak: Kaynak, r: TekrarSatiri) => {
  const d = denemeler(r.ham);
  return (d.surum ?? 0) < OKUMA_SURUMU && (d.surumSayi ?? 0) < EN_COK_SURUM_DENEMESI && eskiKuralliMi(kaynak, r.aciklama, r.ham);
};

/** Last time a source had nothing left to retry: the texts are not downloaded again every hour just to check */
const sonBakis = new Map<Kaynak, number>();
/** Last look for files lost to the reading route: at most one query per source every SERVIS_ARA_SAAT */
const sonServisBakisi = new Map<Kaynak, number>();

/**
 * Open ads of the source due for another try today, by kaynak_id; nearest deadline
 * first. The try is counted HERE, before the scan, so a scan that fails does not repeat
 * the same downloads on every run of the day.
 */
export async function tekrarOkunacaklar(db: SupabaseClient, kaynak: Kaynak, filtre: FiltreProfili): Promise<Map<string, TekrarSatiri>> {
  const hedef = new Map<string, TekrarSatiri>();
  const simdi = Date.now();
  const esik = simdi - ARA_SAAT * SAAT;
  const servisEsigi = simdi - SERVIS_ARA_SAAT * SAAT;
  if (!KAYNAKLAR.has(kaynak)) return hedef;
  // Within a day of a pass that left nothing to retry, only files lost to the reading
  // route are looked for, and only while a route is set up
  const yalnizServis = (sonBakis.get(kaynak) ?? 0) > esik;
  if (yalnizServis && (!claudeYoluAcikMi() || (sonServisBakisi.get(kaynak) ?? 0) > servisEsigi)) return hedef;
  sonServisBakisi.set(kaynak, simdi);

  const bugun = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date(simdi));
  let sorgu = db
    .from("kariyer_ilanlar")
    .select("id, kaynak_id, baslik, aciklama, son_basvuru, gorulme, ham")
    .eq("kaynak", kaynak);
  // İŞKUR: only Kamu ads (their text always starts with the marker, a failed read too).
  // Rows left from the old private-sector term searches are never listed by the Kamu
  // search again and are not scored; they would only take this source's retry places
  if (kaynak === "iskur") sorgu = sorgu.like("aciklama", `${ISKUR_KAMU_ISARETI}%`);
  // A pass for the reading route only: the database returns just the flagged ads, not every
  // open ad's whole text (the transfer sonBakis exists to avoid)
  if (yalnizServis) sorgu = sorgu.like("ham->>ekler", `%${OKUMA_SERVISI_NEDENI}%`);
  const { data, error } = await sorgu
    .not("kaynak_id", "is", null)
    .is("kaldirildi", null)
    .or(`son_basvuru.is.null,son_basvuru.gte.${bugun}`)
    .gte("gorulme", new Date(simdi - 45 * 24 * SAAT).toISOString())
    .order("son_basvuru", { ascending: true, nullsFirst: false })
    .limit(300);
  if (error) throw new Error(`metinsiz ilanlar okunamadı: ${error.message}`);

  const sonGunSiniri = gunEkle(bugun, SON_GUN_PENCERESI);
  // The route, not the file, failed: tried again within hours and whatever the count says.
  // The stored ad's last try is its last download; before any retry that is when it was stored
  const servisAdayi = (r: TekrarSatiri) => servisArizaliMi(r.ham) && (denemeler(r.ham).servisSayi ?? 0) < EN_COK_SERVIS_DENEMESI;
  const servisIcin = (r: TekrarSatiri) => claudeYoluAcikMi() && servisAdayi(r) && new Date(denemeler(r.ham).son ?? r.gorulme).getTime() < servisEsigi;
  const metinIcin = (r: TekrarSatiri) => {
    const d = denemeler(r.ham);
    if (servisIcin(r)) return true;
    return (
      !yalnizServis &&
      new Date(d.son ?? r.gorulme).getTime() < esik &&
      (((d.sayi ?? 0) < EN_COK_DENEME && metniEksikMi(kaynak, r.aciklama, r.ham)) || surumuEski(kaynak, r) || kurumSayfasiBekliyor(kaynak, r))
    );
  };
  // Due within two days and not looked at today: the deadline may have been extended
  const sonGunIcin = (r: TekrarSatiri) =>
    !yalnizServis &&
    SON_GUN_KAYNAKLARI.has(kaynak) &&
    !!r.son_basvuru &&
    r.son_basvuru <= sonGunSiniri &&
    new Date(String(r.ham?.sonGunBakisi ?? 0)).getTime() < esik;
  // A route that failed a moment ago is probed with a few files, not with all of them
  const yoklama = simdi - sonGorselServisArizasi() < SERVIS_YOKLAMA_SAAT * SAAT;
  let servisSirasi = 0;
  const uygun = ((data ?? []) as TekrarSatiri[])
    .filter(
      (r) =>
        (metinIcin(r) || sonGunIcin(r)) &&
        // Results notices and academic calls are dropped by their title; their text changes nothing
        !duyuruEngeli({ kaynak, baslik: r.baslik, ham: r.ham as HamIlan["ham"] }, filtre)
    )
    // A text that is missing outright before one that is only shorter than it could be,
    // then texts read under older rules, then the deadline checks
    .map((r, sira) => ({ r, sira, eksik: metniEksikMi(kaynak, r.aciklama, r.ham), metin: metinIcin(r) }))
    .sort((a, b) => Number(b.metin) - Number(a.metin) || Number(b.eksik) - Number(a.eksik) || a.sira - b.sira)
    .map(({ r, eksik, metin }) => ({ ...r, surumIcin: metin && !eksik, sonGunIcin: !metin }))
    .filter((r) => !yoklama || !servisIcin(r) || servisSirasi++ < SERVIS_YOKLAMA);
  if (!yalnizServis && uygun.length <= EN_COK_ILAN) sonBakis.set(kaynak, simdi);
  // Flagged ads this pass leaves waiting (not due yet, past the probe places or the run's limit)
  const secilen = new Set(uygun.slice(0, EN_COK_ILAN).map((r) => r.id));
  bekleyenServis.set(
    kaynak,
    ((data ?? []) as TekrarSatiri[]).filter(
      (r) => servisAdayi(r) && !secilen.has(r.id) && !duyuruEngeli({ kaynak, baslik: r.baslik, ham: r.ham as HamIlan["ham"] }, filtre)
    ).length
  );

  for (const r of uygun.slice(0, EN_COK_ILAN)) {
    const d = denemeler(r.ham);
    const yenidenOkuma = {
      ...d,
      // A try the reading route swallowed is not one of the file's EN_COK_DENEME tries;
      // it is counted apart (EN_COK_SERVIS_DENEMESI)
      sayi: (d.sayi ?? 0) + (servisIcin(r) ? 0 : 1),
      ...(servisIcin(r) ? { servisSayi: (d.servisSayi ?? 0) + 1 } : {}),
      son: new Date(simdi).toISOString(),
      ...(surumuEski(kaynak, r) ? { surumSayi: (d.surumSayi ?? 0) + 1 } : {}),
      ...(kurumSayfasiBekliyor(kaynak, r) ? { disSayfaSayi: (d.disSayfaSayi ?? 0) + 1 } : {}),
    };
    // A deadline check is not a text try: only its own day is stamped
    const ham = r.sonGunIcin
      ? { ...(r.ham ?? {}), sonGunBakisi: new Date(simdi).toISOString() }
      : { ...(r.ham ?? {}), yenidenOkuma, ...(sonGunIcin(r) ? { sonGunBakisi: new Date(simdi).toISOString() } : {}) };
    const { error: h } = await db.from("kariyer_ilanlar").update({ ham }).eq("id", r.id);
    // An uncounted try could repeat every run; leave the ad for tomorrow instead
    if (h) continue;
    hedef.set(r.kaynak_id, { ...r, ham });
  }
  return hedef;
}

/** Stores what the source read for the ads above; returns how many texts got better */
export async function tekrarOkunanlariYaz(
  db: SupabaseClient,
  hedef: Map<string, TekrarSatiri>,
  ilanlar: HamIlan[],
  log: (m: string) => void
): Promise<number> {
  let iyilesen = 0;
  for (const i of ilanlar) {
    const r = i.kaynakId ? hedef.get(i.kaynakId) : undefined;
    if (!r) continue;
    // A later deadline is taken whatever came of the text (an extension); never an earlier one
    const sonBasvuru = dahaGecTarih(r.son_basvuru, i.sonBasvuru);
    if (sonBasvuru) log(`  son başvuru uzatıldı: ${r.baslik.slice(0, 70)} (${r.son_basvuru} -> ${sonBasvuru})`);
    if (r.sonGunIcin) {
      if (!sonBasvuru) continue;
      const { error: h } = await db.from("kariyer_ilanlar").update({ son_basvuru: sonBasvuru }).eq("id", r.id);
      if (h) log(`  son başvuru yazılamadı (${r.baslik.slice(0, 60)}): ${h.message}`);
      continue;
    }
    // Linked notices' notes (worker/takip.ts) are not part of the ad's own text
    const eski = takipNotlari(r.ham).reduce((m, n) => m.replace(n, ""), r.aciklama ?? "").trim();
    const yeni = (i.aciklama ?? "").trim();
    const tamam = !metniEksikMi(i.kaynak, yeni, i.ham);
    // The source read it under the current rules: whatever came of it, this ad is not
    // picked again for the rules alone
    const yenidenOkuma = { ...denemeler(r.ham), surum: OKUMA_SURUMU };
    // Still nothing but the "on the institution's site" note (Kariyer Kapısı ilanTipi 2, the
    // page could not be read again): never better, however much longer its reason makes it.
    // Stored, it would flag a paid re-score of an ad still scored from its title alone
    const yalnizNot = metniOkunmadiMi(yeni);
    // Better = complete now, or clearly longer; never a much shorter text over a real one.
    // A text that was complete and is only read again under the new rules must not shrink
    // much either: new limits keep more, so a far shorter text is a failed read
    const daha =
      !yalnizNot &&
      (r.surumIcin
        ? yeni !== eski && yeni.length >= eski.length * 0.8 && (tamam || yeni.length >= eski.length + 200)
        : tamam
          ? eski.length < KISA_METIN || yeni.length >= eski.length * 0.6
          : yeni.length >= eski.length + 200);
    if (!daha || (pozisyonSayisi(r.ham) > 0 && pozisyonSayisi(i.ham) === 0)) {
      if (r.surumIcin) {
        log(`  yeni kurallarla okunan metin eskisinden iyi değil, eskisi kaldı: ${r.baslik.slice(0, 70)} (${eski.length} -> ${yeni.length} karakter)`);
      } else {
        log(`  metin yine okunamadı (${denemeler(r.ham).sayi}/${EN_COK_DENEME}): ${r.baslik.slice(0, 70)}`);
      }
      const surumYaz = (denemeler(r.ham).surum ?? 0) < OKUMA_SURUMU;
      // What became of the institution's page is kept even though the note stays as it was:
      // a link that is not official or a follow-up notice is then not tried again, and an
      // old ad leaves the one-off institution-page queue (kurumSayfasiBekliyor)
      const disSayfa = yalnizNot ? (i.ham as { disSayfa?: unknown } | undefined)?.disSayfa : undefined;
      // The route answered this time and the file still gave no text: the file is the
      // problem now, so its record replaces the one that blamed the route (and the daily,
      // counted retries take over)
      // Only when each flagged file was really fetched and read again: a detail page that
      // timed out (no records at all) or a download that failed says nothing about the file
      const yeniEkler = (i.ham as { ekler?: unknown } | undefined)?.ekler;
      const ekKimligi = (e: NonNullable<EkIzi>) => String(e.url ?? e.ad ?? "");
      const servisBitti =
        servisArizaliMi(r.ham) &&
        Array.isArray(yeniEkler) &&
        !servisArizaliMi(i.ham) &&
        servisArizaliEkler(r.ham).every((e) => (yeniEkler as EkIzi[]).some((y) => !!y && ekKimligi(y) === ekKimligi(e) && y.durum !== "indirilemedi"));
      // The mirror case: this try of an unflagged ad was swallowed by the route. The record
      // says so from now on (read again within hours) and the try counted above is given back
      const servisBasladi = !servisArizaliMi(r.ham) && Array.isArray(yeniEkler) && servisArizaliMi(i.ham);
      const geriVerilen = servisBasladi ? { ...denemeler(r.ham), sayi: Math.max(0, (denemeler(r.ham).sayi ?? 1) - 1) } : null;
      const hamYaz = surumYaz || disSayfa !== undefined || servisBitti || servisBasladi;
      if (hamYaz || sonBasvuru) {
        const { error: h } = await db
          .from("kariyer_ilanlar")
          .update({
            ...(hamYaz
              ? {
                  ham: {
                    ...(r.ham ?? {}),
                    ...(surumYaz ? { yenidenOkuma } : {}),
                    ...(geriVerilen ? { yenidenOkuma: { ...geriVerilen, ...(surumYaz ? { surum: OKUMA_SURUMU } : {}) } } : {}),
                    ...(disSayfa !== undefined ? { disSayfa } : {}),
                    ...(servisBitti || servisBasladi ? { ekler: yeniEkler } : {}),
                  },
                }
              : {}),
            ...(sonBasvuru ? { son_basvuru: sonBasvuru } : {}),
          })
          .eq("id", r.id);
        if (h) log(`  okuma sürümü yazılamadı (${r.baslik.slice(0, 60)}): ${h.message}`);
      }
      continue;
    }
    // An empty column is filled from the source; a stored date only moves later (above)
    const sonGun = r.son_basvuru ? sonBasvuru : kaynakTarihi(i.sonBasvuru);
    // Notes of notices linked to this ad (worker/takip.ts) stay in front of the new text,
    // unless the collector put the same notice in it again
    const yeniHam = (i.ham as Record<string, unknown> | undefined) ?? {};
    const notlar = takipNotlari(r.ham, takipKimlikleri(yeniHam)).filter((n) => !yeni.includes(n));
    const takip = takipBirlestir(r.ham, yeniHam);
    const { error } = await db
      .from("kariyer_ilanlar")
      .update({
        aciklama: [...notlar, yeni].join("\n\n"),
        ham: { ...(r.ham ?? {}), ...yeniHam, ...(takip ? { takip } : {}), yenidenOkuma },
        ...(sonGun ? { son_basvuru: sonGun } : {}),
        // No text at all = the detail page never opened, so the title may be made from the
        // address (Yerel Yönetimler) and the institution and city missing
        ...(eski ? {} : { baslik: i.baslik, ...(i.sirket ? { sirket: i.sirket } : {}), ...(i.sehir ? { sehir: i.sehir } : {}) }),
        // Kurum Dışı: the position is known only once the form is read ("… A.Ş. — Kütüphaneci")
        ...(eski && i.kaynak === "iskurkurumdisi" && i.baslik !== r.baslik
          ? { baslik: i.baslik, ...(i.sirket ? { sirket: i.sirket } : {}) }
          : {}),
      })
      .eq("id", r.id);
    if (error) {
      log(`  yeniden okunan metin yazılamadı (${r.baslik.slice(0, 60)}): ${error.message}`);
      continue;
    }
    iyilesen++;
    log(`  metin yeniden okundu: ${r.baslik.slice(0, 70)} (${eski.length} -> ${yeni.length} karakter)`);
    // Re-scored at the start of the next run; an ad with no score yet is picked up there
    // anyway. One she applied to or turned down keeps its score: a lifted score would mail it again.
    const { data: e } = await db.from("kariyer_eslesmeler").select("olcum, geri_bildirim, basvuru_durumu").eq("ilan_id", r.id).maybeSingle();
    if (!e || e.geri_bildirim === "ilgilenmedim" || e.basvuru_durumu) continue;
    const { error: h } = await db
      .from("kariyer_eslesmeler")
      .update({ olcum: { ...((e.olcum as Record<string, unknown> | null) ?? {}), yeniden: true } })
      .eq("ilan_id", r.id);
    if (h) log(`  yeniden puanlama işaretlenemedi (${r.baslik.slice(0, 60)}): ${h.message}`);
  }
  return iyilesen;
}

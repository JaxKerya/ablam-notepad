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

import type { SupabaseClient } from "@supabase/supabase-js";
import { duyuruEngeli, type FiltreProfili, type HamIlan, type Kaynak } from "../lib/kariyer";
import { kaynakTarihi } from "./degerlendir";

/** Sources that read an announcement's own page or file; the others carry their text in the list */
const KAYNAKLAR = new Set<Kaynak>(["kamuilan", "iskurkamu", "yerelyonetim", "kariyerkapisi", "ilangov", "adalet"]);

const SAAT = 3_600_000;
/** "Every day", with slack so that a run a little earlier than yesterday's still counts */
const ARA_SAAT = 20;
/** After a week of daily tries the file is not going to become readable */
const EN_COK_DENEME = 7;
/** Per source and run: retries share the source's detail limit with new ads */
const EN_COK_ILAN = 5;
/** Below this the text is a title echo or a note, not an announcement */
const KISA_METIN = 400;

/**
 * Notes the collectors write when the ad's own file could not be read (kamuilan.ts,
 * iskurkamu.ts). "[Dikkat: … Duyurunun metni okunamadı" is about another notice of the
 * institution and does not make the ad itself unread.
 */
const OKUNAMADI_NOTU = /\[İlanın [^\]]*(?:metni okunamadı|dosyası okunamadı|indirilemedi; yalnız)/;
/** No file to read; when one is added İŞKUR Kamu lists the ad under another id */
const DOSYASIZ = "[İlanın dosyası yok;";

/** An attachment that may be readable another day: not a size or format problem */
function iyilesebilirEk(e: { durum?: string; tur?: string; neden?: string } | null): boolean {
  if (!e) return false;
  if (e.durum === "indirilemedi" || e.durum === "taranmis" || e.durum === "bos") return true;
  // A maintenance or refusal page served instead of the file
  if (e.durum === "desteklenmiyor" && e.tur === "html") return true;
  // 8-20 MB: goes to Claude only, so this is a failed call (over 20 MB never goes)
  return e.durum === "buyuk" && /metin yolu/.test(e.neden ?? "");
}

interface TekrarSatiri {
  id: string;
  kaynak_id: string;
  baslik: string;
  aciklama: string | null;
  son_basvuru: string | null;
  gorulme: string;
  ham: Record<string, unknown> | null;
}

/** True when the stored (or freshly read) text does not stand for the whole announcement */
export function metniEksikMi(kaynak: Kaynak, aciklama: string | null | undefined, ham: unknown): boolean {
  const metin = (aciklama ?? "").trim();
  if (metin.startsWith(DOSYASIZ)) return false;
  if (metin.length < KISA_METIN || OKUNAMADI_NOTU.test(metin)) return true;
  const h = (ham ?? {}) as { ekler?: unknown; ekSayisi?: unknown };
  // Yerel Yönetimler: the page is a one-paragraph summary, the announcement is the attachment
  if (kaynak === "yerelyonetim" && h.ekSayisi === 0) return true;
  return Array.isArray(h.ekler) && h.ekler.some(iyilesebilirEk);
}

/** Kariyer Kapısı's two requests can fail one by one; a text without its positions must not replace one with them */
const pozisyonSayisi = (ham: unknown) => Number((ham as { pozisyonSayisi?: unknown } | null)?.pozisyonSayisi) || 0;

const denemeler = (ham: TekrarSatiri["ham"]) => (ham?.yenidenOkuma ?? {}) as { sayi?: number; son?: string };

/** Last time a source had nothing left to retry: the texts are not downloaded again every hour just to check */
const sonBakis = new Map<Kaynak, number>();

/**
 * Open ads of the source due for another try today, by kaynak_id; nearest deadline
 * first. The try is counted HERE, before the scan, so a scan that fails does not repeat
 * the same downloads on every run of the day.
 */
export async function tekrarOkunacaklar(db: SupabaseClient, kaynak: Kaynak, filtre: FiltreProfili): Promise<Map<string, TekrarSatiri>> {
  const hedef = new Map<string, TekrarSatiri>();
  const simdi = Date.now();
  const esik = simdi - ARA_SAAT * SAAT;
  if (!KAYNAKLAR.has(kaynak) || (sonBakis.get(kaynak) ?? 0) > esik) return hedef;

  const bugun = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date(simdi));
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select("id, kaynak_id, baslik, aciklama, son_basvuru, gorulme, ham")
    .eq("kaynak", kaynak)
    .not("kaynak_id", "is", null)
    .is("kaldirildi", null)
    .or(`son_basvuru.is.null,son_basvuru.gte.${bugun}`)
    .gte("gorulme", new Date(simdi - 45 * 24 * SAAT).toISOString())
    .order("son_basvuru", { ascending: true, nullsFirst: false })
    .limit(300);
  if (error) throw new Error(`metinsiz ilanlar okunamadı: ${error.message}`);

  const uygun = ((data ?? []) as TekrarSatiri[]).filter((r) => {
    const d = denemeler(r.ham);
    return (
      (d.sayi ?? 0) < EN_COK_DENEME &&
      new Date(d.son ?? r.gorulme).getTime() < esik &&
      metniEksikMi(kaynak, r.aciklama, r.ham) &&
      // Results notices and academic calls are dropped by their title; their text changes nothing
      !duyuruEngeli({ kaynak, baslik: r.baslik }, filtre)
    );
  });
  if (uygun.length <= EN_COK_ILAN) sonBakis.set(kaynak, simdi);

  for (const r of uygun.slice(0, EN_COK_ILAN)) {
    const ham = { ...(r.ham ?? {}), yenidenOkuma: { sayi: (denemeler(r.ham).sayi ?? 0) + 1, son: new Date(simdi).toISOString() } };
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
    const eski = (r.aciklama ?? "").trim();
    const yeni = (i.aciklama ?? "").trim();
    const tamam = !metniEksikMi(i.kaynak, yeni, i.ham);
    // Better = complete now, or clearly longer; never a much shorter text over a real one
    const daha = tamam ? eski.length < KISA_METIN || yeni.length >= eski.length * 0.6 : yeni.length >= eski.length + 200;
    if (!daha || (pozisyonSayisi(r.ham) > 0 && pozisyonSayisi(i.ham) === 0)) {
      log(`  metin yine okunamadı (${denemeler(r.ham).sayi}/${EN_COK_DENEME}): ${r.baslik.slice(0, 70)}`);
      continue;
    }
    const sonBasvuru = r.son_basvuru ? undefined : kaynakTarihi(i.sonBasvuru);
    const { error } = await db
      .from("kariyer_ilanlar")
      .update({
        aciklama: yeni,
        ham: { ...(r.ham ?? {}), ...((i.ham as Record<string, unknown> | undefined) ?? {}), yenidenOkuma: r.ham?.yenidenOkuma },
        ...(sonBasvuru ? { son_basvuru: sonBasvuru } : {}),
        // No text at all = the detail page never opened, so the title may be made from the
        // address (Yerel Yönetimler) and the institution and city missing
        ...(eski ? {} : { baslik: i.baslik, ...(i.sirket ? { sirket: i.sirket } : {}), ...(i.sehir ? { sehir: i.sehir } : {}) }),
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

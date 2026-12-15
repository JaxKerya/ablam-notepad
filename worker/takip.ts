// Changes to stored ads that the collectors see after the ad was read:
//  - a later deadline in the source's list row (Kariyer Kapısı bitTarih, İŞKUR Kamu and
//    Kurum Dışı row date, Kamu İlan date range). Collectors skip known ids, so before
//    13.12.2026 an extended ad dropped off the site and the "Son günler" mail on its old
//    date. The site, the mails and the re-score queue all read kariyer_ilanlar.son_basvuru,
//    so updating that column is enough.
//  - a correction, extension or cancellation notice linked to a stored ad
//    (worker/kaynaklar/takip.ts): its text goes in front of the ad's text, the ad is
//    re-scored, and a whole-announcement cancellation marks the ad removed (kaldirildi,
//    which hides it like an expired deadline; the row and her feedback stay).
// Only single-row updates; nothing is deleted.

import type { SupabaseClient } from "@supabase/supabase-js";
import { baskaCagriKarisabilir, duyuruGruplari, OZEL_KAYNAK_LISTESI, type DuyuruBilgisi, type Kaynak } from "../lib/kariyer";
import { kaynakTarihi, tumSatirlar } from "./degerlendir";
import { takipNotu, yalinDuyuruMu, type KayitliIlan, type TakipBaglantisi } from "./kaynaklar/takip";

/** A deadline the source's list row gives for an ad (known ids included) */
export interface SonGun {
  kaynakId: string;
  sonBasvuru: string;
}

/** Sources whose later notices are linked to stored ads */
export const TAKIP_KAYNAKLARI = new Set<Kaynak>(["kamuilan", "ilangov", "yerelyonetim"]);

/**
 * The new deadline when it is LATER than the stored one, else undefined. Never earlier,
 * never empty, never over an unknown (null) date: an empty column is filled by the
 * scorer's reading, not here. The new value goes through kaynakTarihi, which drops the
 * placeholder dates some sources give (Kariyer Kapısı's two-years-ahead follow-ups).
 */
export function dahaGecTarih(eski: string | null | undefined, yeni: string | null | undefined): string | undefined {
  const eskiGun = eski?.slice(0, 10);
  if (!eskiGun) return undefined;
  const yeniGun = kaynakTarihi(yeni ?? undefined);
  return yeniGun && yeniGun > eskiGun ? yeniGun : undefined;
}

const bugunTr = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date());

/** Updates son_basvuru of stored ads whose list row now gives a later date; returns how many */
export async function sonGunleriUzat(db: SupabaseClient, kaynak: Kaynak, sonGunler: SonGun[], log: (m: string) => void): Promise<number> {
  const yeni = new Map(sonGunler.filter((s) => s.kaynakId && s.sonBasvuru).map((s) => [s.kaynakId, s.sonBasvuru]));
  if (!yeni.size) return 0;
  const kimlikler = [...yeni.keys()];
  let uzatilan = 0;
  for (let i = 0; i < kimlikler.length; i += 100) {
    const { data, error } = await db
      .from("kariyer_ilanlar")
      .select("id, kaynak_id, baslik, son_basvuru, bit:ham->>bitTarih")
      .eq("kaynak", kaynak)
      .in("kaynak_id", kimlikler.slice(i, i + 100));
    if (error) throw new Error(`son başvuru tarihleri okunamadı: ${error.message}`);
    for (const r of (data ?? []) as { id: string; kaynak_id: string; baslik: string; son_basvuru: string | null; bit: string | null }[]) {
      const gelen = yeni.get(r.kaynak_id);
      const gun = dahaGecTarih(r.son_basvuru, gelen);
      // Kariyer Kapısı's closing hour lives in ham.bitTarih (lib/kariyer.ts sonBasvuruAni):
      // it is written together with an extension, and alone when only the hour changed
      const saatYaz = kaynak === "kariyerkapisi" && !!gelen && gelen !== r.bit && gelen.slice(0, 10) === (gun ?? r.son_basvuru?.slice(0, 10));
      if (!gun && !saatYaz) continue;
      let ham: Record<string, unknown> | null = null;
      if (saatYaz) {
        const { data: tam, error: o } = await db.from("kariyer_ilanlar").select("ham").eq("id", r.id).single();
        if (o) log(`  son başvuru saati okunamadı (${r.baslik.slice(0, 60)}): ${o.message}`);
        else ham = { ...((tam?.ham as Record<string, unknown> | null) ?? {}), bitTarih: gelen };
      }
      if (!gun && !ham) continue;
      const { error: h } = await db
        .from("kariyer_ilanlar")
        .update({ ...(gun ? { son_basvuru: gun } : {}), ...(ham ? { ham } : {}) })
        .eq("id", r.id);
      if (h) {
        log(`  son başvuru güncellenemedi (${r.baslik.slice(0, 60)}): ${h.message}`);
        continue;
      }
      if (gun) {
        uzatilan++;
        log(`  son başvuru uzatıldı: ${r.baslik.slice(0, 70)} (${r.son_basvuru} -> ${gun})`);
      } else {
        log(`  son başvuru saati güncellendi: ${r.baslik.slice(0, 70)} (${r.bit ?? "-"} -> ${gelen})`);
      }
    }
  }
  if (uzatilan) log(`${kaynak}: ${uzatilan} ilanın son başvuru tarihi uzatıldı`);
  return uzatilan;
}

interface TakipKaydi {
  kimlik: string;
  baslik?: string;
  tur?: string;
  tarih?: string;
  /** The note as written in front of the text; put back when the text is read again (yenidenoku.ts) */
  not?: string;
}

const takipKayitlari = (ham: unknown): TakipKaydi[] => {
  const t = (ham as { takip?: unknown } | null)?.takip;
  return Array.isArray(t) ? (t as TakipKaydi[]).filter((k) => k && typeof k.kimlik === "string") : [];
};

/**
 * Notes of linked notices, to keep in front of a text that replaces the stored one.
 * haric: notices the new text already carries (Kamu İlan attaches its institution's
 * notices again when the ad is read again), whose note would only repeat them.
 */
export function takipNotlari(ham: unknown, haric: ReadonlySet<string> = new Set()): string[] {
  return takipKayitlari(ham)
    .filter((k) => !haric.has(k.kimlik))
    .map((k) => k.not)
    .filter((n): n is string => typeof n === "string" && n.length > 0);
}

/** Ids of the notices listed in a ham.takip */
export const takipKimlikleri = (ham: unknown): Set<string> => new Set(takipKayitlari(ham).map((k) => k.kimlik));

/**
 * ham.takip of a re-read ad: the stored entries (with their notes) plus the new ones the
 * collector attached. A fresh ham.takip must not replace the stored one: the notes would be
 * lost and the next run would link the same notice again. undefined when neither has one.
 */
export function takipBirlestir(eski: unknown, yeni: unknown): TakipKaydi[] | undefined {
  const varMi = (h: unknown) => Array.isArray((h as { takip?: unknown } | null)?.takip);
  if (!varMi(eski) && !varMi(yeni)) return undefined;
  const kayitlar = takipKayitlari(eski);
  const bilinen = new Set(kayitlar.map((k) => k.kimlik));
  return [...kayitlar, ...takipKayitlari(yeni).filter((k) => !bilinen.has(k.kimlik))];
}

/**
 * An ad whose deadline passed up to this many days ago is still a target, for an extension
 * only (worker/kaynaklar/takip.ts takipAdaylari): the notice often comes on or after the old
 * deadline, when the ad had already left the open list (İçişleri 1170 4/B, 11 -> 18.12.2026).
 */
const UZATMA_GERI_GUN = 30;

const gunOnce = (gun: string, fark: number) => {
  const t = new Date(`${gun}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - fark);
  return t.toISOString().slice(0, 10);
};

/** The source's stored open ads (and recently expired ones, flagged), for matching notices to them; best effort */
export async function kayitlilariOku(db: SupabaseClient, kaynak: Kaynak): Promise<KayitliIlan[]> {
  if (!TAKIP_KAYNAKLARI.has(kaynak)) return [];
  const bugun = bugunTr();
  // In pages: PostgREST cuts a response at 1000 rows (worker/degerlendir.ts tumSatirlar)
  const sonGunEsigi = gunOnce(bugun, UZATMA_GERI_GUN);
  const gorulmeEsigi = new Date(Date.now() - 90 * 86_400_000).toISOString();
  let satirlar: Record<string, unknown>[];
  try {
    satirlar = await tumSatirlar<Record<string, unknown>>(() =>
      db
        .from("kariyer_ilanlar")
        .select("kaynak_id, sirket, baslik, url, yayin_tarihi, son_basvuru, gorulme, takip:ham->takip, duyuruNotu:ham->duyuruNotu", { count: "exact" })
        .eq("kaynak", kaynak)
        .not("kaynak_id", "is", null)
        .is("kaldirildi", null)
        .or(`son_basvuru.is.null,son_basvuru.gte.${sonGunEsigi}`)
        .gte("gorulme", gorulmeEsigi)
        .order("gorulme", { ascending: false })
        .order("id", { ascending: true })
    );
  } catch (e) {
    throw new Error(`kayıtlı ilanlar okunamadı: ${(e as Error).message}`);
  }
  return satirlar.map((r) => ({
    kaynakId: String(r.kaynak_id),
    kurum: typeof r.sirket === "string" ? r.sirket : "",
    baslik: typeof r.baslik === "string" ? r.baslik : "",
    url: typeof r.url === "string" ? r.url : null,
    yayin: typeof r.yayin_tarihi === "string" ? r.yayin_tarihi : null,
    sonBasvuru: typeof r.son_basvuru === "string" ? r.son_basvuru : null,
    gorulme: typeof r.gorulme === "string" ? r.gorulme : "",
    takip: takipKayitlari({ takip: r.takip }).map((k) => k.kimlik),
    takipBilinir: Array.isArray(r.takip),
    duyuruNotu: Number(r.duyuruNotu) || 0,
    suresiGecti: typeof r.son_basvuru === "string" && r.son_basvuru.slice(0, 10) < bugun,
  }));
}

/**
 * Ids of the notices already linked by takipleriUygula (entries with a kind) to ANY of the
 * source's ads, closed and expired ones included. kayitlilariOku sees only open ads, so once
 * a notice's first target was closed or expired, the notice (still listed for weeks) would
 * match a second, live ad and close or annotate it wrongly. A linked notice is never linked
 * again. Kamu İlan's notices attached when an ad was first stored carry no kind and are left out.
 */
export async function bagliDuyurulariOku(db: SupabaseClient, kaynak: Kaynak): Promise<Set<string>> {
  if (!TAKIP_KAYNAKLARI.has(kaynak)) return new Set();
  // In pages, ordered by id: the result is a set (worker/degerlendir.ts tumSatirlar)
  const gorulmeEsigi = new Date(Date.now() - 180 * 86_400_000).toISOString();
  let satirlar: { takip: unknown }[];
  try {
    satirlar = await tumSatirlar<{ takip: unknown }>(() =>
      db
        .from("kariyer_ilanlar")
        .select("takip:ham->takip", { count: "exact" })
        .eq("kaynak", kaynak)
        .not("ham->takip", "is", null)
        .gte("gorulme", gorulmeEsigi)
        .order("id", { ascending: true })
    );
  } catch (e) {
    throw new Error(`bağlı duyurular okunamadı: ${(e as Error).message}`);
  }
  return new Set(satirlar.flatMap((r) => takipKayitlari({ takip: r.takip }).filter((k) => k.tur).map((k) => k.kimlik)));
}

/**
 * Closes the other sites' copies of an ad a cancellation notice just closed. The notice is
 * published on one site (ilan.gov.tr, Yerel Yönetimler) while the same announcement stays
 * listed on Kamu İlan and İŞKUR Kamu, so before this the cancelled call kept showing up
 * through its copies (Bozköy itfaiye eri, 13.12.2026). Copies are found by the strict rule
 * the e-mail and the scorer use (lib/kariyer.ts duyuruGruplari: same institution and
 * deadline day, every member matches every other), and only when that institution has no
 * other call that day, or its calls that day are told apart by disjoint roles in every
 * title (lib/kariyer.ts baskaCagriKarisabilir; worker/degerlendir.ts kopyalariBul does the same). Each copy gets
 * the same note and kaldirildi; its ham.takip entry carries a source-prefixed id, so it is
 * never mistaken for one of that source's own notices. Only single-row updates.
 */
export async function kopyalariKapat(
  db: SupabaseClient,
  kapanan: DuyuruBilgisi & { id: string },
  b: Pick<TakipBaglantisi, "duyuruKimligi" | "baslik" | "tur" | "tarih">,
  not: string,
  log: (m: string) => void
): Promise<number> {
  const gun = kapanan.son_basvuru?.slice(0, 10);
  if (!gun) return 0;
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select("id, kaynak, baslik, sirket, son_basvuru, aciklama, kaldirildi, ham")
    .eq("son_basvuru", gun)
    .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
    .neq("kaynak", "iskur")
    .order("gorulme", { ascending: true })
    .limit(1000);
  if (error) throw new Error(error.message);
  type Satir = DuyuruBilgisi & { id: string; aciklama: string | null; kaldirildi: string | null; ham: unknown };
  const satirlar = (data ?? []) as Satir[];
  const ben = satirlar.find((s) => s.id === kapanan.id) ?? { ...kapanan, aciklama: null, kaldirildi: null, ham: null };
  const adaylar = satirlar.some((s) => s.id === kapanan.id) ? satirlar : [...satirlar, ben];
  const gruplar = duyuruGruplari(adaylar, (s) => s);
  const grup = gruplar.find((g) => g.includes(ben));
  if (!grup || grup.length < 2) return 0;
  // Another call of the same institution that day: the cancellation may be that one's
  // (not when every title names a role and the calls' roles are disjoint)
  if (baskaCagriKarisabilir(gruplar, grup, (s) => s)) {
    log(`  iptalin kopyalarına dokunulmadı: kurumun aynı gün başka çağrısı var (${kapanan.baslik.slice(0, 60)})`);
    return 0;
  }
  const kimlik = `${kapanan.kaynak}:${b.duyuruKimligi}`;
  let kapatilan = 0;
  for (const k of grup) {
    if (k === ben || k.kaldirildi) continue;
    const ham = (k.ham as Record<string, unknown> | null) ?? {};
    const kayitlar = takipKayitlari(ham);
    if (kayitlar.some((x) => x.kimlik === kimlik)) continue;
    const { error: h } = await db
      .from("kariyer_ilanlar")
      .update({
        aciklama: [not, (k.aciklama ?? "").trim()].filter(Boolean).join("\n\n"),
        ham: { ...ham, takip: [...kayitlar, { kimlik, baslik: b.baslik, tur: b.tur, tarih: b.tarih, not }] },
        kaldirildi: new Date().toISOString(),
      })
      .eq("id", k.id)
      .is("kaldirildi", null);
    if (h) {
      log(`  kopya kapatılamadı (${k.kaynak}: ${k.baslik.slice(0, 60)}): ${h.message}`);
      continue;
    }
    kapatilan++;
    log(`  iptal edilen ilanın kopyası da kaldırıldı: ${k.kaynak}: ${k.baslik.slice(0, 70)}`);
  }
  return kapatilan;
}

/**
 * A linked notice that was stored as an ad of its own before it could be linked (an
 * extension notice titled only "SÜRE UZATIM İLANI" became a card with the notice's own
 * listing dates, 14.12.2026): that record is marked removed, its content now stands in
 * front of the ad it refers to. Only a record whose title names nothing (yalinDuyuruMu,
 * the titles the collectors no longer store); a zeyilname that names its call stays an ad
 * of its own, as ilan.gov.tr stores it on purpose. Left alone when she gave feedback on
 * it or applied.
 */
export async function duyuruKaydiniKapat(
  db: SupabaseClient,
  kaynak: Kaynak,
  duyuruKimligi: string,
  hedefId: string,
  hedefBaslik: string,
  log: (m: string) => void
): Promise<boolean> {
  const { data: d, error } = await db
    .from("kariyer_ilanlar")
    .select("id, baslik, sirket")
    .eq("kaynak", kaynak)
    .eq("kaynak_id", duyuruKimligi)
    .is("kaldirildi", null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!d || d.id === hedefId || !yalinDuyuruMu(d.baslik, d.sirket ?? "")) return false;
  const { data: e, error: h0 } = await db.from("kariyer_eslesmeler").select("geri_bildirim, basvuru_durumu").eq("ilan_id", d.id).maybeSingle();
  if (h0) throw new Error(h0.message);
  if (e?.geri_bildirim || e?.basvuru_durumu) return false;
  const { error: h } = await db.from("kariyer_ilanlar").update({ kaldirildi: new Date().toISOString() }).eq("id", d.id).is("kaldirildi", null);
  if (h) throw new Error(h.message);
  log(`  ayrı kaydedilmiş duyuru kaldırıldı: ${d.baslik.slice(0, 60)} (asıl ilan: ${hedefBaslik.slice(0, 60)})`);
  return true;
}

/** Writes linked notices into their stored ads; returns how many were linked */
export async function takipleriUygula(
  db: SupabaseClient,
  kaynak: Kaynak,
  baglantilar: TakipBaglantisi[],
  log: (m: string) => void
): Promise<number> {
  let baglanan = 0;
  for (const b of baglantilar) {
    const { data: r, error } = await db
      .from("kariyer_ilanlar")
      .select("id, baslik, sirket, aciklama, son_basvuru, kaldirildi, ham")
      .eq("kaynak", kaynak)
      .eq("kaynak_id", b.hedefKaynakId)
      .maybeSingle();
    if (error || !r) {
      log(`  duyuru bağlanamadı ("${b.baslik.slice(0, 50)}"): ${error?.message ?? "ilan bulunamadı"}`);
      continue;
    }
    const ham = (r.ham as Record<string, unknown> | null) ?? {};
    const kayitlar = takipKayitlari(ham);
    if (kayitlar.some((k) => k.kimlik === b.duyuruKimligi)) continue;
    const not = takipNotu(b);
    const sonBasvuru = b.sonBasvuru ? dahaGecTarih(r.son_basvuru, b.sonBasvuru) : undefined;
    const kapat = b.tamIptal && !r.kaldirildi;
    const { error: h } = await db
      .from("kariyer_ilanlar")
      .update({
        aciklama: [not, (r.aciklama ?? "").trim()].filter(Boolean).join("\n\n"),
        ham: { ...ham, takip: [...kayitlar, { kimlik: b.duyuruKimligi, baslik: b.baslik, tur: b.tur, tarih: b.tarih, not }] },
        ...(sonBasvuru ? { son_basvuru: sonBasvuru } : {}),
        ...(kapat ? { kaldirildi: new Date().toISOString() } : {}),
      })
      .eq("id", r.id);
    if (h) {
      log(`  duyuru bağlanamadı (${r.baslik.slice(0, 60)}): ${h.message}`);
      continue;
    }
    baglanan++;
    log(
      `  duyuru bağlandı: "${b.baslik.slice(0, 60)}" (${b.tur}${b.tarih ? `, ${b.tarih}` : ""}) -> ${r.baslik.slice(0, 70)}` +
        (sonBasvuru ? `; son başvuru ${r.son_basvuru} -> ${sonBasvuru}` : "") +
        (kapat ? "; ilan iptal edildi, kaldırıldı olarak işaretlendi" : "")
    );
    try {
      await duyuruKaydiniKapat(db, kaynak, b.duyuruKimligi, r.id, r.baslik, log);
    } catch (e) {
      log(`  ayrı kaydedilmiş duyuru kapatılamadı ("${b.baslik.slice(0, 50)}"): ${(e as Error).message}`);
    }
    if (kapat) {
      try {
        await kopyalariKapat(db, { id: r.id, kaynak, baslik: r.baslik, sirket: r.sirket, son_basvuru: sonBasvuru ?? r.son_basvuru }, b, not, log);
      } catch (e) {
        log(`  iptal edilen ilanın kopyaları kapatılamadı (${r.baslik.slice(0, 60)}): ${(e as Error).message}`);
      }
    }
    // Re-scored with the notice in front at the start of the next run (same rule as a
    // re-read text, yenidenoku.ts): one she applied to or turned down keeps its score.
    // A removed ad is hidden everywhere, so a re-score would be a wasted paid call.
    if (kapat || r.kaldirildi) continue;
    // Still past its deadline (an extension of an expired ad whose new date was not later):
    // hidden like any expired ad, so not worth a paid re-score
    const gecerliSon = (sonBasvuru ?? r.son_basvuru)?.slice(0, 10);
    if (gecerliSon && gecerliSon < bugunTr()) continue;
    const { data: e } = await db.from("kariyer_eslesmeler").select("olcum, geri_bildirim, basvuru_durumu").eq("ilan_id", r.id).maybeSingle();
    if (!e || e.geri_bildirim === "ilgilenmedim" || e.basvuru_durumu) continue;
    const { error: h2 } = await db
      .from("kariyer_eslesmeler")
      .update({ olcum: { ...((e.olcum as Record<string, unknown> | null) ?? {}), yeniden: true } })
      .eq("ilan_id", r.id);
    if (h2) log(`  yeniden puanlama işaretlenemedi (${r.baslik.slice(0, 60)}): ${h2.message}`);
  }
  if (baglanan) log(`${kaynak}: ${baglanan} düzeltme/iptal duyurusu kayıtlı ilana bağlandı`);
  return baglanan;
}

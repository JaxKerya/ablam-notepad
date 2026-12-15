// Toplanan ilanları kaydeder, filtreler, modelle puanlar.
//
// Sıra önemli ve her adım bir öncekinden ucuz:
//   1. parmak izi -> zaten kayıtlıysa hiç dokunma (ücretsiz)
//   2. sert filtre -> şehir uyuşmuyorsa model çağrılmaz (ücretsiz)
//   3. model -> puan + gerekçe (~$0,016 per public ad, measured 09.12.2026)
// Elenenler de kaydediliyor (karar = "ele", puan 0) ki aynı ilan bir sonraki
// koşuda tekrar gelmesin ve "neden bildirilmedi" sorusunun cevabı dursun.
//
// Bir koruma daha var, modelden önce: GÜNLÜK TAVAN. Bugünkü model harcaması
// GUNLUK_MALIYET_USD'yi aştıysa ilan kaydedilir ama puanlanmaz; ertesi gün
// yarımKalanlar tamamlar. Profil değişince ya da bir kaynak patlayınca fatura
// sınırsız büyümesin.
//
// Kaynaklar arası "benzer başlık" tekilleştirmesi DENENDİ ve KALDIRILDI: ilk
// koşuda iki yanlış pozitif verdi (aynı üniversitenin "Araştırma Görevlisi" ile
// "Öğretim Üyesi" ilanı). Yanlış eleme yanlış bildirimden kötü — gizlenen ilan
// bir daha görülmüyor. Tam parmak izi tekilleştirmesi (lib/kariyer.ts) duruyor.
// Since 09.12.2026 copies of one announcement are recognised at READ time instead
// (lib/kariyer.ts duyuruGruplari): one card on the site, one e-mail; every copy is
// still stored, nothing is hidden at write time. Since 12.12.2026 they are also SCORED
// together (kopyalariBul): the copies' texts go to the model in one message and the one
// result is written to every copy, so no copy is judged on the part its own site carried.

import type { SupabaseClient } from "@supabase/supabase-js";
import { chatJsonOlculu, type AiOlcum } from "../lib/ai";
import { AnthropicYoluHatasi, claudeSemaliJson, claudeYoluAcikMi } from "../lib/ai-anthropic";
import {
  CIKARIM_MODELI,
  CIKARIM_SEMASI,
  CIKARIM_SISTEMI,
  CIKARIM_SURUMU,
  cikarimMetni,
  cikarimMi,
  cikarimOzeti,
  kodDenetimi,
  type IlanCikarimi,
  type KesinBilgiler,
} from "../lib/kariyer-cikarim";
import {
  baskaCagriKarisabilir,
  DOSYASIZ_NOTU,
  duyuruEngeli,
  duyuruGruplari,
  ekDogrula,
  ILAN_GUVENILIRLIGI,
  ISKUR_KAMU_ISARETI,
  ISKUR_KURUM_DISI_NOTU,
  ISKUR_KAMU_KOSULU,
  kamuIlaniMi,
  kararVer,
  metniOkunmadiMi,
  onlisansProfiliMi,
  OZEL_KAYNAK_LISTESI,
  parmakIzi,
  profilBosMu,
  riskDogrula,
  riskliPuan,
  sadelestir,
  sertFiltre,
  YALNIZ_BASLIK_NOTU,
  yasHesapla,
  type FiltreProfili,
  type HamIlan,
  type KariyerProfili,
  type Kaynak,
} from "../lib/kariyer";
import { degerlendirmePrompt, grupMetni, ilanMetni, onElemeMetni, onElemePrompt, PROMPT_V2, type SabitBilgiler } from "../lib/kariyer-prompts";
import { donemSirasi, durumDogrula } from "../lib/kpss-tercih";

export interface DegerlendirmeOzeti {
  yeni: number;
  filtreElenen: number;
  /** Ucuz ön eleme kapısında elenen (modele hiç gitmedi) */
  kapiElenen: number;
  /** Günlük tavan yüzünden puanlanmadan bekleyen */
  tavanBekleyen: number;
  /** Re-scores left for next run: the run's extraction share is used up or the route is down */
  cikarimBekleyen: number;
  degerlendirilen: number;
  bildir: number;
  ozet: number;
  maliyetUsd: number;
  hatalar: string[];
}

export const bosOzet = (): DegerlendirmeOzeti => ({
  yeni: 0, filtreElenen: 0, kapiElenen: 0, tavanBekleyen: 0, cikarimBekleyen: 0, degerlendirilen: 0, bildir: 0, ozet: 0, maliyetUsd: 0, hatalar: [],
});

/**
 * Sources that list public-sector hiring only; see the gate note in puanlaVeKaydet.
 * "iskur" counts for its Kamu-filter ads only (kamuIlaniMi): since 08.12.2026 nothing
 * else is collected there, and the title gate had dropped 65 of 67 open ones although
 * their text was downloaded (12.12.2026).
 */
const KAPISIZ_KAYNAKLAR = new Set<string>(["ilangov", "kamuilan", "yerelyonetim", "kariyerkapisi", "iskurkamu", "iskurkurumdisi", "adalet", "osym", "pomem", "iskur"]);
/** Below this many characters the ad text is a stub (title echo, search snippet, "metni okunamadı" note) */
const KISA_ACIKLAMA = 300;
const ACIKLAMASIZ_TAVAN = 70;

const GUNLUK_TAVAN_USD =Number(process.env.GUNLUK_MALIYET_USD) || 1;
/**
 * Share of the daily cap kept for new ads (YENI_ILAN_PAYI env, 0-0.9, default 0.25): the
 * re-score queue starts no ad once only this much of the cap is left. New ads use all of it.
 */
const YENI_ILAN_PAYI = (() => {
  const p = Number(process.env.YENI_ILAN_PAYI);
  return process.env.YENI_ILAN_PAYI && Number.isFinite(p) && p >= 0 && p <= 0.9 ? p : 0.25;
})();

const SAYFA_BOYU = 1000;
/**
 * Every row of a query, read in pages: PostgREST cuts a response at 1000 rows whatever
 * .limit() says, and reports nothing. `kur` builds the query anew for each page; it must
 * select with { count: "exact" } and order by a unique key, or pages can skip or repeat
 * rows. A short read throws: a partial list is the fault this exists to prevent.
 */
export async function tumSatirlar<T>(
  kur: () => { range(bas: number, son: number): PromiseLike<{ data: unknown; count: number | null; error: { message: string } | null }> },
  enCokSatir = 50_000
): Promise<T[]> {
  const hepsi: T[] = [];
  for (;;) {
    const { data, count, error } = await kur().range(hepsi.length, hepsi.length + SAYFA_BOYU - 1);
    if (error) throw new Error(error.message);
    if (count === null) throw new Error('tumSatirlar: the query must select with { count: "exact" }');
    const sayfa = (Array.isArray(data) ? data : []) as T[];
    hepsi.push(...sayfa);
    if (hepsi.length >= count) return hepsi;
    if (!sayfa.length) throw new Error(`liste yarım kaldı: ${hepsi.length}/${count} satır`);
    if (hepsi.length >= enCokSatir) throw new Error(`${enCokSatir} satır tavanı aşıldı`);
  }
}

/**
 * Bugün (UTC) harcanan model ücreti: bugün yazılan satırların maliyetUsd + oncekiMaliyetUsd
 * değeri. Önceki günlerin ücreti satırda gecmisMaliyetUsd'ye taşınır (gecmiseYaz) ve
 * sayılmaz; 13.12.2026'ya kadar yeniden puanlanan satır eski günlerin ücretini de bugüne
 * yazıyordu (denetim). Bu sürümden önce bugün yazılmış satırlar gün sonuna dek fazla sayar.
 */
async function bugunkuHarcama(db: SupabaseClient, log: (m: string) => void): Promise<number> {
  const gun = new Date().toISOString().slice(0, 10);
  let satirlar: { maliyetUsd?: unknown; onceki?: unknown }[];
  try {
    satirlar = await tumSatirlar<{ maliyetUsd?: unknown; onceki?: unknown }>(() =>
      db
        .from("kariyer_eslesmeler")
        .select("maliyetUsd:olcum->maliyetUsd, onceki:olcum->oncekiMaliyetUsd", { count: "exact" })
        .gte("degerlendirildi", `${gun}T00:00:00Z`)
        .order("ilan_id", { ascending: true })
    );
  } catch {
    // Okunamıyorsa "sıfır harcandı" değil "bilinmiyor": tavan dolu say, toplama sürsün
    return Number.POSITIVE_INFINITY;
  }
  // oncekiMaliyetUsd: calls of an earlier pass spent today (a second pass, a re-score of a
  // row first scored today); what earlier days spent sits in gecmisMaliyetUsd
  const puanlama = satirlar.reduce((t, r) => t + (Number(r.maliyetUsd) || 0) + (Number(r.onceki) || 0), 0);
  // Plus what reading scanned PDFs and image files cost today: worker/ana.ts writes it on
  // each scan's row (15.12.2026; until then that spend was under no cap at all). The reads
  // themselves are not stopped by the cap, they only use it up: an unread ad is scored blind
  const okumalariOku = () =>
    db.from("kariyer_taramalar").select("okuma_maliyet").gte("baslangic", `${gun}T00:00:00Z`).gt("okuma_maliyet", 0).limit(1000);
  let { data, error } = await okumalariOku();
  // The column is added by db/kariyer-okuma-maliyeti.sql; before that nothing is counted
  // (42703: "column kariyer_taramalar.okuma_maliyet does not exist", measured 15.12.2026)
  const sutunYok = (h: { code?: string; message: string }) => h.code === "42703" || /okuma_maliyet/.test(h.message);
  if (error && sutunYok(error)) return puanlama;
  // One more try: this half of the sum must not stop the scoring over a passing hiccup
  if (error) ({ data, error } = await okumalariOku());
  if (error) {
    if (sutunYok(error)) return puanlama;
    // Still unknown: the cap counts as full, like above
    log(`dosya okuma harcaması okunamadı: ${error.message}`);
    return Number.POSITIVE_INFINITY;
  }
  return puanlama + ((data ?? []) as { okuma_maliyet?: unknown }[]).reduce((t, r) => t + (Number(r.okuma_maliyet) || 0), 0);
}

/**
 * Yeniden puanlanacak ilanlar: eşleşmesi "olcum.yeniden = true" ile
 * işaretlenmiş olanlar (app/api/kariyer/yeniden-degerlendir). Satır silinmiyor:
 * bildirildi korunuyor (aynı ilan ikinci kez e-postalanmasın), eski ücret
 * yeni ölçüme "oncekiMaliyetUsd" olarak taşınıyor (inceleme bulgusu).
 */
async function yenidenPuanlanacaklar(db: SupabaseClient, sinir: number) {
  const { data } = await db
    .from("kariyer_eslesmeler")
    .select("ilan_id, olcum, karar, bildirildi, geri_bildirim, basvuru_durumu, degerlendirildi, kariyer_ilanlar!inner(id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, ham)")
    // Public-sector ads only: a flagged private-board ad is not worth a model call
    .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
    // A removed ad (cancelled, gone from the source) is hidden everywhere; no paid re-score
    .is("kariyer_ilanlar.kaldirildi", null)
    .eq("olcum->>yeniden", "true")
    .limit(sinir);
  return yenidenSatirlari(data);
}

/**
 * Ads of a gate-free source still holding an old "Ön eleme" row: they were dropped on
 * their title before the source joined KAPISIZ_KAYNAKLAR (İŞKUR Kamu, 12.12.2026). They
 * are scored like a re-score; the row's new gerekce takes them out of this query, so it
 * drains by itself and is empty once every such ad was read. Ads past their deadline stay.
 * Only "iskur": the other gate-free sources joined long ago, and adalet / most ilan.gov.tr
 * ads carry no deadline, so their old gate rows would bring back closed ads. The deadline
 * is filtered in the query, not after .limit(): expired rows never leave this set and
 * would otherwise fill the limit for good.
 */
async function kapidaKalanlar(db: SupabaseClient, sinir: number) {
  const bugun = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date());
  const { data } = await db
    .from("kariyer_eslesmeler")
    .select("ilan_id, olcum, karar, bildirildi, geri_bildirim, basvuru_durumu, degerlendirildi, kariyer_ilanlar!inner(id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, ham)")
    .like("gerekce", "Ön eleme:%")
    .eq("kariyer_ilanlar.kaynak", "iskur")
    .like("kariyer_ilanlar.aciklama", `${ISKUR_KAMU_ISARETI}%`)
    .is("kariyer_ilanlar.kaldirildi", null)
    .or(`son_basvuru.is.null,son_basvuru.gte.${bugun}`, { referencedTable: "kariyer_ilanlar" })
    .limit(sinir);
  return yenidenSatirlari(data);
}

/** Stamp on a "Filtre: … lisans" row that the current education rule has checked it */
const EGITIM_KONTROL_SURUMU = 1;

/**
 * One-time recovery (13.12.2026): the education pre-filter did not know "Ön-Lisans",
 * "Meslek Yüksek Okulu" or "MYO" and dropped mixed ads as bachelor's-only. Rows of the last
 * 30 days still holding that "Filtre:" verdict are tested again with the current sertFiltre;
 * the ones that pass are returned to be scored like a re-score (the row is replaced, never
 * deleted; damgaKarari keeps any mail stamp). The ones still dropped get
 * olcum.egitimKontrol, so each row is read once, not every run. Closed and removed ads stay.
 */
async function lisansFiltresindeKalanlar(db: SupabaseClient, filtre: FiltreProfili, sinir: number, log: (m: string) => void) {
  if (!filtre.onlisans) return [];
  const bugun = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date());
  const { data, error } = await db
    .from("kariyer_eslesmeler")
    .select("ilan_id, olcum, karar, bildirildi, geri_bildirim, basvuru_durumu, degerlendirildi, kariyer_ilanlar!inner(id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, ham)")
    .like("gerekce", "Filtre: ilan yalnız%lisans%")
    .is("olcum->>egitimKontrol", null)
    .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
    .is("kariyer_ilanlar.kaldirildi", null)
    .gte("kariyer_ilanlar.gorulme", new Date(Date.now() - 30 * 86_400_000).toISOString())
    .or(`son_basvuru.is.null,son_basvuru.gte.${bugun}`, { referencedTable: "kariyer_ilanlar" })
    .limit(sinir);
  if (error) {
    log(`lisans filtresinde kalan ilanlar okunamadı: ${error.message}`);
    return [];
  }
  const gecenler: ReturnType<typeof yenidenSatirlari> = [];
  let kalan = 0;
  for (const r of yenidenSatirlari(data)) {
    const ham: HamIlan = {
      kaynak: r.ilan.kaynak as Kaynak,
      baslik: r.ilan.baslik,
      sehir: r.ilan.sehir ?? undefined,
      aciklama: r.ilan.aciklama ?? undefined,
      ham: (r.ilan.ham ?? undefined) as HamIlan["ham"],
    };
    if (!sertFiltre(ham, filtre)) {
      gecenler.push(r);
      continue;
    }
    kalan++;
    const { error: h } = await db
      .from("kariyer_eslesmeler")
      .update({ olcum: { ...(r.onceki.olcum ?? {}), egitimKontrol: EGITIM_KONTROL_SURUMU } })
      .eq("ilan_id", r.ilan.id);
    if (h) log(`  lisans filtresi kontrol damgası yazılamadı (${r.ilan.baslik.slice(0, 60)}): ${h.message}`);
  }
  if (gecenler.length || kalan) {
    log(`lisans filtresi yeniden denetlendi: ${gecenler.length} ilan yeni kuralla geçti ve puanlanacak, ${kalan} ilan yine elendi`);
  }
  return gecenler;
}

/** kariyer_eslesmeler rows with their ad embedded -> what puanlaVeKaydet needs for a re-score */
function yenidenSatirlari(
  data: { olcum: unknown; karar: unknown; bildirildi: unknown; geri_bildirim?: unknown; basvuru_durumu?: unknown; degerlendirildi?: unknown; kariyer_ilanlar: unknown }[] | null
) {
  return (data ?? []).flatMap((r) => {
    const i = (Array.isArray(r.kariyer_ilanlar) ? r.kariyer_ilanlar[0] : r.kariyer_ilanlar) as {
      id: string; kaynak: string; kaynak_id: string | null; baslik: string; sirket: string | null;
      sehir: string | null; aciklama: string | null; url: string | null; son_basvuru: string | null; ham: unknown;
    } | null;
    if (!i) return [];
    const onceki = oncekiSonuc(r);
    return [{ ilan: i, oncekiMaliyetUsd: maliyetToplami(onceki.olcum), onceki }];
  });
}

/** The verdict a re-scored row had before; see damgaKarari */
interface OncekiSonuc {
  karar: string;
  bildirildi: string | null;
  /** The row's olcum: yukseldiDamga, gucluGitti and gecmisMaliyetUsd live on in it */
  olcum: Record<string, unknown> | null;
  geriBildirim: string | null;
  /** She marked it applied (basvuru_durumu) */
  basvurdu: boolean;
  /** When the row was scored last; a copy's earlier cost counts in today's cap only if today */
  degerlendirildi: string | null;
}

/** A kariyer_eslesmeler row (karar, bildirildi, olcum, geri_bildirim, basvuru_durumu) -> OncekiSonuc */
function oncekiSonuc(e: {
  karar?: unknown; bildirildi?: unknown; olcum?: unknown; geri_bildirim?: unknown; basvuru_durumu?: unknown; degerlendirildi?: unknown;
}): OncekiSonuc {
  return {
    karar: typeof e.karar === "string" ? e.karar : "",
    bildirildi: typeof e.bildirildi === "string" ? e.bildirildi : null,
    olcum: e.olcum && typeof e.olcum === "object" ? (e.olcum as Record<string, unknown>) : null,
    geriBildirim: typeof e.geri_bildirim === "string" ? e.geri_bildirim : null,
    basvurdu: !!e.basvuru_durumu,
    degerlendirildi: typeof e.degerlendirildi === "string" ? e.degerlendirildi : null,
  };
}

interface ModelCevabi {
  puan?: unknown;
  gerekce?: unknown;
  uyusan?: unknown;
  uyusmayan?: unknown;
  /** Modelin ilan metninden okuduğu son başvuru tarihi, YYYY-AA-GG; yoksa null */
  sonBasvuru?: unknown;
  /** Copies sent together turned out to be different calls (prompt rule "AYNI DUYURU") */
  farkliDuyuru?: unknown;
  /** İlan güvenilirliği: kritik | orta | null ve kısa etiketler (bkz. lib/kariyer.ts RISK_TAVANI) */
  risk?: unknown;
  uyarilar?: unknown;
}

/**
 * Modelin çıkardığı tarih makul mü: biçim doğru, geçmişte değil, iki yıldan
 * uzak değil. ilan.gov.tr yapılandırılmış tarih vermiyor; metindeki tarihi
 * model okuyor (denetim önerisi). Kaynak zaten tarih verdiyse dokunulmaz.
 */
function makulTarih(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(v + "T12:00:00Z");
  if (Number.isNaN(t)) return null;
  const gun = (t - Date.now()) / 86_400_000;
  // Geçmiş tarih de saklanır (bir yıla kadar): süresi geçmiş ilan "tarih
  // bilinmiyor" olup filtreden geçmesin (inceleme bulgusu). İki yıldan ileri = uydurma.
  return gun >= -365 && gun <= 730 ? v : null;
}

/**
 * A deadline given by the source is checked too. Kariyer Kapısı puts a placeholder two
 * years ahead on follow-up notices (2028-12-08 on a 08.12.2026 notice), which showed as
 * the deadline and kept the model's real date out (that is only used when the source
 * gave none). A public call runs days to weeks; eight months ahead is a placeholder.
 */
export function kaynakTarihi(v: string | undefined): string | undefined {
  const gun = v?.slice(0, 10);
  if (!gun || !/^\d{4}-\d{2}-\d{2}$/.test(gun)) return undefined;
  const t = Date.parse(gun + "T12:00:00Z");
  if (Number.isNaN(t)) return undefined;
  const fark = (t - Date.now()) / 86_400_000;
  return fark >= -365 && fark <= 240 ? gun : undefined;
}

const metin = (v: unknown) => (typeof v === "string" ? v.trim() : "");
// Etiketler: en fazla 3'er, 60 karakteri geçen cümleye dönmüş madde atılır (prompt'ta kural var)
const dizi = (v: unknown) =>
  Array.isArray(v) ? v.map(metin).filter((x) => x && x.length <= 60).slice(0, 3) : [];

/**
 * Ablamın "ilgilenmedim" dedikleri — modele olumsuz örnek. En yeni 12 tanesi
 * yeter: liste uzadıkça prompt büyür, sinyal büyümez.
 */
async function olumsuzOrnekler(db: SupabaseClient): Promise<string[]> {
  const { data } = await db
    .from("kariyer_eslesmeler")
    .select("geri_bildirim_notu, kariyer_ilanlar(baslik, sirket, sehir)")
    .eq("geri_bildirim", "ilgilenmedim")
    .order("geri_bildirim_ts", { ascending: false })
    .limit(12);
  // "Başvurdum" ilgisizlik değil, tersi; olumsuz örnek olarak modele gitmesin
  return (data ?? []).filter((e) => !/ba[sş]vurdu/i.test(e.geri_bildirim_notu ?? "")).map((e) => {
    const i = (Array.isArray(e.kariyer_ilanlar) ? e.kariyer_ilanlar[0] : e.kariyer_ilanlar) as
      | { baslik: string; sirket: string | null; sehir: string | null }
      | null;
    const parcalar = [i?.baslik, i?.sirket, i?.sehir].filter(Boolean).join(", ");
    return e.geri_bildirim_notu ? `${parcalar} — "${e.geri_bildirim_notu}"` : parcalar;
  });
}

/**
 * Facts she entered herself in Tercih Rehberi (newest round's state: gender, program,
 * KPSS P93) and today's date, for prompt v2. Best effort: missing pieces are left out.
 */
export async function sabitBilgileriOku(db: SupabaseClient): Promise<SabitBilgiler> {
  const bugun = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Istanbul" }).format(new Date());
  const sabit: SabitBilgiler = { bugun };
  const { data } = await db.from("kpss_tercih").select("donem, durum");
  const satir = ((data ?? []) as { donem: string; durum: unknown }[]).sort((a, b) => donemSirasi(String(b.donem)) - donemSirasi(String(a.donem)))[0];
  if (!satir) return sabit;
  const durum = durumDogrula(satir.durum);
  if (durum.cinsiyet) sabit.cinsiyet = durum.cinsiyet;
  if (typeof durum.puan === "number") sabit.p93 = durum.puan;
  if (durum.program) {
    // The whole code -> name map (~800 entries): a numeric key in a PostgREST JSON path is read as an array index
    const { data: p } = await db.from("kpss_tercih").select("programlar:veri->programlar").eq("donem", satir.donem).maybeSingle();
    const ad = ((p as { programlar?: Record<string, unknown> } | null)?.programlar ?? {})[durum.program];
    if (typeof ad === "string" && ad) sabit.program = ad;
  }
  return sabit;
}

/** Sistem prompt'u bir koşuda bir kez kuruluyor; her ilan için yeniden değil. */
export async function degerlendiriciKur(db: SupabaseClient, profil: KariyerProfili, filtre?: FiltreProfili) {
  const sabit = PROMPT_V2 ? await sabitBilgileriOku(db).catch(() => null) : null;
  // Birth date from the profile form first; otherwise her own words in the summary ("26 yaşında")
  const yas = (profil.kisisel?.dogumTarihi && yasHesapla(profil.kisisel.dogumTarihi)) || Number(/(\d{2})\s*yaşında/i.exec(profil.ozet)?.[1]);
  if (sabit && yas >= 15 && yas <= 70) sabit.yas = yas;
  if (sabit && profil.kisisel) sabit.kisisel = profil.kisisel;
  // The facts the extraction's post-by-post code check compares (kodDenetimi); a run that
  // found the extraction table missing tries it again next run (db/kariyer-cikarim.sql)
  kesinBilgiler = {
    onlisans: filtre?.onlisans ?? onlisansProfiliMi(profil),
    ...(sabit?.cinsiyet ? { cinsiyet: sabit.cinsiyet } : {}),
    ...(typeof sabit?.p93 === "number" ? { p93: sabit.p93 } : {}),
    ...(profil.kisisel ? { kisisel: profil.kisisel } : {}),
  };
  cikarimTablosuYok = false;
  return degerlendirmePrompt(profil, await olumsuzOrnekler(db), filtre, sabit);
}

/** Profile facts for kodDenetimi, set by degerlendiriciKur at the start of each scoring pass */
let kesinBilgiler: KesinBilgiler = { onlisans: false };

/**
 * Extractions this process made, by text hash. The worker runs as one long process
 * (--dongu), so this keeps a paid extraction whose scoring failed from being paid again
 * every hour (above all while the table is missing), and keeps its cost waiting
 * (odenmemisUsd) until a row that records it is written (cikarimOdendi).
 */
const cikarimBellegi = new Map<string, { veri: IlanCikarimi | null; odenmemisUsd: number; zaman: number; model: string }>();
/** A failed extraction is tried again after this long (a timeout may pass, a refusal stays) */
const CIKARIM_YENIDEN_MS = 24 * 3600_000;
/**
 * Fresh extractions for RE-scores per worker run: a mass re-score (profile edit, a new
 * prompt) would otherwise run for hours before any source is scanned or any mail sent.
 * The rest keep their "yeniden" flag and go on next run. New ads are never held back.
 */
const CIKARIM_YENIDEN_SINIRI = Number(process.env.CIKARIM_YENIDEN_SINIRI) || 25;
let cikarimYenidenSayaci = 0;
/** Called once per worker run (worker/ana.ts tekKosu) */
export function cikarimSayaciniSifirla() {
  cikarimYenidenSayaci = 0;
  ertelenenYeniden = 0;
  // "Two in a row" means within one run, not one blip tonight and one tomorrow
  cikarimArdisikHata = 0;
}
/**
 * Route failures (the call never ran: 5xx, network, key or credit errors) pause the
 * extraction instead of shutting it off for the run: two in a row, or one lasting error,
 * pause it for a while. During a pause new ads are scored on their text (they must not
 * wait) and re-scores keep their flag for a later run. A failure of the call itself
 * (billed: a refusal, a cut or malformed answer) pauses nothing.
 */
let cikarimArdisikHata = 0;
let cikarimAraSonu = 0;
const CIKARIM_ARA_MS = 10 * 60_000;
const CIKARIM_KALICI_ARA_MS = 30 * 60_000;
/** Re-scores held back this run because the extraction route was down (their flag stays) */
let ertelenenYeniden = 0;
/** Timeouts after 10+ min by text hash: the same text timing out twice is the text, not the route */
const cikarimUzunHatalar = new Map<string, { n: number; zaman: number }>();
/**
 * Statuses the same request gets again (bad request, too large, unprocessable): the text,
 * not the route. A lasting error (kalici: no credit, a rejected key) is the route and wins
 */
const KALICI_DURUM = /^(?:Anthropic|OpenRouter) (400|413|422)\b/;
/** The ANTHROPIC_API_KEY-missing line is written once per process */
let anahtarYokYazildi = false;

/**
 * The extraction gate (15.12.2026). An ad with no stored extraction is first scored on its
 * text alone (the scorer of before 12.12.2026); the extraction model reads it only when that score leaves
 * something to settle. Measured on 377 extractions ($85.82, 13-14.12.2026): 67% of the
 * money went to ads that ended at 0-10 (academic staff, tradesmen, lisans-only intakes),
 * 92% to ads at 0-24, and 6 ads reached 50+.
 *
 * It runs when the text-only score is at least CIKARIM_PUAN_ESIGI (a high score is
 * confirmed or corrected post by post), when the announcement already held a verdict
 * above "listele" (a changed text must not drop it on the scorer's word alone), or when
 * the text is long and names a post level she can hold: a multi-post intake is where the
 * scorer alone may miss the one open post. A text-only low score on a short ad stands.
 * Nothing is hidden: the ad keeps that score. The rule that fired and the text-only score
 * are kept in olcum.cikarim (kapi, onPuan) so the gate can be measured.
 */
const CIKARIM_PUAN_ESIGI = (() => {
  const n = Number(process.env.CIKARIM_PUAN_ESIGI);
  return Number.isFinite(n) && n >= 0 && n <= 100 && process.env.CIKARIM_PUAN_ESIGI?.trim() ? n : 15;
})();
const CIKARIM_UZUN_METIN = 15_000;
/**
 * Post levels up to önlisans, on sadelestir-folded text. Spellings as the ads write them:
 * "ön lisans", "Önlis.", "M.Y.O.", "orta öğretim/öğrenim", "meslek lisesi", "iki yıllık",
 * "KPSSP93" (no word break before the P), "KPSS P 94"
 */
const ALT_OGRENIM =
  /\bon ?lisans|\bon ?lis\b|\bmeslek yuksek ?okul|\bmyo\b|\bm y o\b|\borta ?ogre[nt]im|\blise|\bilk ?ogre[nt]im|\bilkokul|\bortaokul|\b(?:iki|2) yillik|(?:\b|kpss)p ?9[34]\b/;
type CikarimKurali = "puan" | "onceki" | "uzun" | "yok";
function cikarimKurali(onPuan: number, metin: string, oncedenGuclu: boolean): CikarimKurali {
  if (onPuan >= CIKARIM_PUAN_ESIGI) return "puan";
  if (oncedenGuclu) return "onceki";
  // NFC first: a decomposed "ö" would fold to "o " and split the word
  return metin.length >= CIKARIM_UZUN_METIN && ALT_OGRENIM.test(sadelestir(metin.normalize("NFC"))) ? "uzun" : "yok";
}

type MetinCevabi = { veri: ModelCevabi; olcum: AiOlcum; ham: string };
/**
 * Text-only answers that were paid for but whose row could not be written yet (the
 * extraction they called for was not available): reused by text + prompt for a day, so
 * the next run neither pays the call again nor loses its cost
 */
const metinCevapBellegi = new Map<string, { cevap: MetinCevabi; zaman: number }>();

/** The extraction's cost is now on a written row: a later reuse of it is free */
function cikarimOdendi(ozet: string) {
  const b = cikarimBellegi.get(ozet);
  if (b) b.odenmemisUsd = 0;
}
/** kariyer_cikarimlar is missing (db/kariyer-cikarim.sql not run yet): extract, do not store */
let cikarimTablosuYok = false;

interface CikarimSonucu {
  veri: IlanCikarimi | null;
  /** Also the cost of a failed attempt (a refusal or a cut answer is billed) */
  maliyetUsd: number;
  model: string;
  sn: number;
  onbellek: boolean;
  ozet: string;
  /**
   * No extraction because the route is down for now (a pause, an outage), not because of
   * the text: a re-score scored without it keeps its flag and is done again later
   */
  gecici?: boolean;
  /** No extraction because the gate found none was needed (cikarimKurali) or the ad has no text */
  atlandi?: boolean;
}

const tabloYokMu = (e: { code?: string; message: string }) =>
  e.code === "PGRST205" || e.code === "42P01" || /does not exist|schema cache/i.test(e.message);

/**
 * A re-score that needs a fresh extraction cannot get one now: the route is paused or the
 * run's share is used up. Asked before the text-only score is paid for (see puanlaVeKaydet)
 */
function cikarimBekletir(): boolean {
  if (!claudeYoluAcikMi()) return false;
  if (Date.now() < cikarimAraSonu) {
    ertelenenYeniden++;
    return true;
  }
  return cikarimYenidenSayaci >= CIKARIM_YENIDEN_SINIRI;
}

/**
 * The announcement's extraction (lib/kariyer-cikarim.ts) that this process or the table
 * already holds for this exact text; no model call. A remembered failure counts (veri null)
 */
async function kayitliCikarim(
  db: SupabaseClient,
  metin: string,
  ilanIdler: string[],
  log: (m: string) => void
): Promise<CikarimSonucu | undefined> {
  const ozet = cikarimOzeti(metin);
  const bellek = cikarimBellegi.get(ozet);
  if (bellek && (bellek.veri || Date.now() - bellek.zaman < CIKARIM_YENIDEN_MS)) {
    return { veri: bellek.veri, maliyetUsd: bellek.odenmemisUsd, model: bellek.model, sn: 0, onbellek: true, ozet };
  }
  if (!cikarimTablosuYok) {
    const { data, error } = await db.from("kariyer_cikarimlar").select("cikarim, model, ilan_idler").eq("metin_ozeti", ozet).maybeSingle();
    if (error) {
      if (tabloYokMu(error)) {
        cikarimTablosuYok = true;
        log("çıkarım tablosu yok (db/kariyer-cikarim.sql çalıştırılmadı): çıkarımlar yapılıyor ama saklanmıyor");
      } else log(`  kayıtlı çıkarım okunamadı: ${error.message}`);
    } else if (data && cikarimMi(data.cikarim)) {
      // Same text, maybe one more ad id (an identical copy is sent once): keep the list whole
      const eski = (data.ilan_idler ?? []) as string[];
      const eksik = ilanIdler.filter((id) => !eski.includes(id));
      if (eksik.length) await db.from("kariyer_cikarimlar").update({ ilan_idler: [...eski, ...eksik] }).eq("metin_ozeti", ozet);
      return { veri: data.cikarim, maliyetUsd: 0, model: String(data.model ?? ""), sn: 0, onbellek: true, ozet };
    }
  }
  return undefined;
}

/**
 * One extraction call for a text that has no stored extraction (stored when the table exists).
 * A failure returns veri null: the ad then keeps the score it got on its text alone.
 */
async function yeniCikarim(
  db: SupabaseClient,
  metin: string,
  ilanIdler: string[],
  log: (m: string) => void,
  /**
   * A re-score: counts against CIKARIM_YENIDEN_SINIRI. null comes back when the run's share
   * is used up or the extraction route is down; the caller then leaves the flag for next run
   */
  yeniden: boolean
): Promise<CikarimSonucu | null> {
  const ozet = cikarimOzeti(metin);
  if (!claudeYoluAcikMi()) {
    if (!anahtarYokYazildi) log("ANTHROPIC_API_KEY ve OpenRouter yedeği yok: çıkarım kapalı, ilanlar yalnız metniyle puanlanıyor");
    anahtarYokYazildi = true;
    return { veri: null, maliyetUsd: 0, model: "", sn: 0, onbellek: false, ozet };
  }
  if (Date.now() < cikarimAraSonu) {
    if (yeniden) {
      ertelenenYeniden++;
      return null;
    }
    return { veri: null, maliyetUsd: 0, model: "", sn: 0, onbellek: false, ozet, gecici: true };
  }
  if (yeniden) {
    if (cikarimYenidenSayaci >= CIKARIM_YENIDEN_SINIRI) return null;
    cikarimYenidenSayaci++;
  }
  const t0 = Date.now();
  try {
    const r = await claudeSemaliJson<IlanCikarimi>({
      model: CIKARIM_MODELI,
      sistem: CIKARIM_SISTEMI,
      kullanici: metin,
      sema: CIKARIM_SEMASI as unknown as Record<string, unknown>,
      // The 71k-character trial took 31k output tokens and 244 s; the 406-post DKMP call
      // ran out at 100k (13.12.2026), so the model maximum
      maxTokens: 128_000,
      timeoutMs: 1_800_000,
      effort: "high",
    });
    const sn = Math.round((Date.now() - t0) / 1000);
    if (!cikarimMi(r.veri)) throw new AnthropicYoluHatasi("çıkarım şemaya uymuyor", false, r.maliyetUsd);
    if (!cikarimTablosuYok) {
      const { error } = await db.from("kariyer_cikarimlar").upsert(
        { metin_ozeti: ozet, ilan_idler: ilanIdler, cikarim: r.veri, surum: CIKARIM_SURUMU, model: r.model, maliyet_usd: r.maliyetUsd, sure_sn: sn },
        { onConflict: "metin_ozeti" }
      );
      if (error) {
        if (tabloYokMu(error)) cikarimTablosuYok = true;
        log(`  çıkarım saklanamadı: ${error.message}`);
      }
    }
    log(`  çıkarım: ${r.veri.kadrolar.length} kadro, ${sn} sn, $${r.maliyetUsd.toFixed(3)}`);
    cikarimArdisikHata = 0;
    cikarimUzunHatalar.delete(ozet);
    cikarimBellegi.set(ozet, { veri: r.veri, odenmemisUsd: r.maliyetUsd, zaman: Date.now(), model: r.model });
    return { veri: r.veri, maliyetUsd: r.maliyetUsd, model: r.model, sn, onbellek: false, ozet };
  } catch (e) {
    const maliyetUsd = e instanceof AnthropicYoluHatasi ? e.maliyetUsd : 0;
    const sn = Math.round((Date.now() - t0) / 1000);
    const mesaj = (e as Error).message;
    // Billed = the call ran and its answer was unusable: the same text would fail again,
    // so the ad goes on with its text and the failure is remembered for a day. The same
    // holds for a request refused as such (400/413/422) and for a text whose call
    // timed out after 10+ min twice (the 30-min limit on a huge ad); outages never count
    const zamanAsimi = maliyetUsd === 0 && sn >= 600 && /timed out|timeout|abort/i.test(mesaj);
    const kalici = e instanceof AnthropicYoluHatasi && e.kalici;
    // Two timeouts count together only within a day: two slow nights a week apart do not
    const onceki = cikarimUzunHatalar.get(ozet);
    const uzunHata = zamanAsimi ? (onceki && Date.now() - onceki.zaman < CIKARIM_YENIDEN_MS ? onceki.n : 0) + 1 : 0;
    if (uzunHata) cikarimUzunHatalar.set(ozet, { n: uzunHata, zaman: Date.now() });
    if (maliyetUsd > 0 || uzunHata >= 2 || (!kalici && KALICI_DURUM.test(mesaj))) {
      cikarimArdisikHata = 0;
      log(`  çıkarım yapılamadı, ilan yalnız metniyle puanlanıyor: ${mesaj}`);
      cikarimBellegi.set(ozet, { veri: null, odenmemisUsd: maliyetUsd, zaman: Date.now(), model: "" });
      return { veri: null, maliyetUsd, model: "", sn, onbellek: false, ozet };
    }
    // Not billed: the route failed (outage, network, key); nothing is remembered for this text
    cikarimArdisikHata++;
    if (kalici || cikarimArdisikHata >= 2) {
      cikarimAraSonu = Date.now() + (kalici ? CIKARIM_KALICI_ARA_MS : CIKARIM_ARA_MS);
      cikarimArdisikHata = 0;
      log(`  çıkarım ${kalici ? 30 : 10} dk duraklatıldı: yeni ilanlar metniyle puanlanır, yeniden puanlamalar bekler`);
    }
    if (yeniden) {
      cikarimYenidenSayaci--;
      ertelenenYeniden++;
      log(`  çıkarım yapılamadı, yeniden puanlama sonraki koşuya kaldı: ${mesaj}`);
      return null;
    }
    log(`  çıkarım yapılamadı, ilan yalnız metniyle puanlanıyor: ${mesaj}`);
    return { veri: null, maliyetUsd: 0, model: "", sn, onbellek: false, ozet, gecici: true };
  }
}

/** The scorer's message: the extraction and the code check first, the text after them */
function puanlamaMesaji(ilanMesaji: string, c: IlanCikarimi | null, log: (m: string) => void): string {
  if (!c) return ilanMesaji;
  // A malformed extraction must never stop the scoring: then the text goes alone
  try {
    return [
      "YAPILANDIRILMIŞ ÖZET (ilan metninden önceden çıkarıldı; metinle çelişirse metin esastır):",
      cikarimMetni(c),
      "",
      "KOD DENETİMİ (profildeki kesin bilgilerle, kadro kadro; bölüm listesi ve öbür şartlar sende):",
      ...kodDenetimi(c, kesinBilgiler),
      "",
      "=== İLAN METNİ ===",
      ilanMesaji,
    ].join(SATIR);
  } catch (e) {
    log(`  çıkarım mesaja çevrilemedi, yalnız metin gidiyor: ${(e as Error).message}`);
    return ilanMesaji;
  }
}

const SATIR = String.fromCharCode(10);

/**
 * Ön eleme kapısı: asıl değerlendirmeden önce, yalnızca başlık+şirket+şehirle
 * "bu ilan ilgili mi" sorusu. Ucuz modele gider (rol "oneleme", varsayılan Luna).
 *
 * Neden: ölçümde modele giden ilanların %90'ı 0-24 alıyordu ve günlük ~$1'ın
 * üçte ikisi oraya gidiyordu. 191 ilanlık kıyasta kapı 0-24'lerin %83'ünü eledi,
 * 50+ ilanların HİÇBİRİNİ elemedi (27.09.2026); ilan başına $0,0001, Sol'un
 * kırkta biri.
 *
 * Kapı DÜŞERSE ilan geçer: eleme kararı ancak açık bir "hayır" ile verilir.
 * Dönen ücret günlük tavana da sayılsın diye çağıran tarafa veriliyor.
 */
async function kapidanGecerMi(
  sistem: string,
  ham: HamIlan
): Promise<{ gecti: boolean; maliyetUsd: number; model: string }> {
  try {
    const { veri, olcum } = await chatJsonOlculu<{ ilgili?: unknown }>({
      mesajlar: [
        { role: "system", content: sistem },
        { role: "user", content: onElemeMetni(ham) },
      ],
      maxTokens: 200,
      rol: "oneleme",
    });
    return { gecti: veri.ilgili !== false, maliyetUsd: olcum.maliyetUsd ?? 0, model: olcum.model ?? "" };
  } catch {
    return { gecti: true, maliyetUsd: 0, model: "" };
  }
}

/** One copy of an announcement to score: the ad, and its earlier cost and verdict when it was scored before */
interface GrupUyesi {
  id: string;
  ham: HamIlan;
  /** Earlier model cost of this row, carried as oncekiMaliyetUsd when this row pays for the call */
  oncekiMaliyetUsd: number;
  onceki?: OncekiSonuc;
}

/** Options of puanlaVeKaydet beyond the ad itself */
interface PuanlamaSecenegi {
  /** Ads scored in this pass, copies included; the caller skips them (one model call per announcement) */
  islenen?: Set<string>;
  /** Copies already found by the caller: the second call made once the model read the deadline. Never a third */
  bulunan?: GrupUyesi[];
  /** Score the ad alone: the model said its "copies" (these ids) are another call */
  grupsuz?: boolean;
  farkli?: string[];
  /** A call for this ad was already paid in this pass: the daily cap does not stop it half way */
  odendi?: boolean;
  /**
   * Extractions of the earlier pass(es) whose cost rides in oncekiMaliyetUsd: marked paid
   * only once the payer's row is written (a failed second pass leaves them to be counted)
   */
  odenecekCikarimlar?: string[];
}

/**
 * The OTHER stored copies of this ad's announcement, by the rule and the candidate set the
 * e-mail uses (worker/bildir.ts kopyaAdaylari, lib/kariyer.ts duyuruGruplari: same
 * institution and deadline day, every member matches every other, two sites never one,
 * ads that left their source included, oldest first). Empty when the ad has no deadline
 * yet, is an İŞKUR job ad or a private-board ad, or when its institution has more than one
 * call that day: two calls scored as one would lend one call's open post to the other.
 * Unless the calls are told apart by their titles (lib/kariyer.ts baskaCagriKarisabilir:
 * every title of every such group names a role, and the groups share none, like MSB's
 * uzman erbaş and sözleşmeli er calls of 13.12.2026).
 * A notice the title rules reject (duyuruEngeli: follow-up, görevde yükselme) is never a
 * copy: it keeps its own "ele" row and its text stays out of the intake's message.
 */
async function kopyalariBul(db: SupabaseClient, ilanId: string, ham: HamIlan, filtre: FiltreProfili): Promise<GrupUyesi[]> {
  const gun = ham.sonBasvuru?.slice(0, 10);
  if (!gun || ham.kaynak === "iskur" || !kamuIlaniMi(ham) || duyuruEngeli(ham, filtre)) return [];
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select(
      "id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, ham, kariyer_eslesmeler(karar, bildirildi, olcum, geri_bildirim, basvuru_durumu, degerlendirildi)"
    )
    .eq("son_basvuru", gun)
    .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
    .neq("kaynak", "iskur")
    .order("gorulme", { ascending: true })
    .limit(1000);
  if (error) throw new Error(`kopyalar okunamadı: ${error.message}`);
  type Satir = {
    id: string; kaynak: string; kaynak_id: string | null; baslik: string; sirket: string | null; sehir: string | null;
    aciklama: string | null; url: string | null; son_basvuru: string | null; ham: unknown; kariyer_eslesmeler: unknown;
  };
  const satirlar = (data ?? []) as Satir[];
  // The ad itself as the caller has it (its deadline may be the model's, not yet stored),
  // in its own place of the order: duyuruGruplari depends on it, as at mail time
  const ben: Satir = {
    id: ilanId, kaynak: ham.kaynak, kaynak_id: ham.kaynakId ?? null, baslik: ham.baslik, sirket: ham.sirket ?? null, sehir: ham.sehir ?? null,
    aciklama: ham.aciklama ?? null, url: ham.url ?? null, son_basvuru: gun, ham: ham.ham ?? null, kariyer_eslesmeler: null,
  };
  const kayitli = satirlar.find((r) => r.id === ilanId);
  const adaylar = kayitli ? satirlar.map((r) => (r === kayitli ? ben : r)) : [...satirlar, ben];
  const bilgi = (r: Satir) => ({ kaynak: r.kaynak, baslik: r.baslik, sirket: r.sirket, son_basvuru: r.son_basvuru });
  const gruplar = duyuruGruplari(adaylar, bilgi);
  const grup = gruplar.find((g) => g.includes(ben));
  if (!grup || grup.length < 2) return [];
  // Another group of the same institution and day = several calls that day: hands off,
  // unless every title names a role and the calls' roles are disjoint
  if (baskaCagriKarisabilir(gruplar, grup, bilgi)) return [];
  // The model already found two of them to be different calls (olcum.farkliKopyalar): alone
  const eslesmesi = (r: Satir) =>
    (Array.isArray(r.kariyer_eslesmeler) ? r.kariyer_eslesmeler[0] : r.kariyer_eslesmeler) as Record<string, unknown> | null | undefined;
  const idler = new Set(grup.map((r) => r.id));
  const farkli = [...grup.filter((r) => r !== ben), ...(kayitli ? [kayitli] : [])].some((r) => {
    const f = (eslesmesi(r)?.olcum as { farkliKopyalar?: unknown } | null | undefined)?.farkliKopyalar;
    return Array.isArray(f) && f.some((id) => idler.has(id) && id !== r.id);
  });
  if (farkli) return [];
  return grup.flatMap((r) => {
    if (r === ben) return [];
    const e = eslesmesi(r);
    const kopya: HamIlan = {
      kaynak: r.kaynak as Kaynak,
      kaynakId: r.kaynak_id ?? undefined,
      baslik: r.baslik,
      sirket: r.sirket ?? undefined,
      sehir: r.sehir ?? undefined,
      aciklama: r.aciklama ?? undefined,
      url: r.url ?? undefined,
      sonBasvuru: r.son_basvuru ?? undefined,
      ham: r.ham ?? undefined,
    };
    if (duyuruEngeli(kopya, filtre)) return [];
    const onceki = e ? oncekiSonuc(e) : undefined;
    return [{ id: r.id, ham: kopya, oncekiMaliyetUsd: maliyetToplami(onceki?.olcum), onceki }];
  });
}

/** maliyetUsd + oncekiMaliyetUsd of an olcum: what a re-score of that row carries forward */
function maliyetToplami(o: Record<string, unknown> | null | undefined): number {
  return (Number(o?.maliyetUsd) || 0) + (Number(o?.oncekiMaliyetUsd) || 0);
}

/**
 * No copy of the announcement gave a text: no text at all, only the "on the institution's
 * site" note or a collector's "title only" note, or a file that was not read. The site
 * does not list such an announcement (lib/kariyer.ts OKUNMADI_KOSULU, app/kariyer/page.tsx
 * okunmadiGizliMi); keep in step. One thing only this side can tell: the note of a linked
 * notice (worker/takip.ts writes it in front of the text, and keeps it in ham.takip) is not
 * the ad's own text, so an ad that has nothing else is still unread. The site reads the
 * result (olcum.okunmadan) before its own rule for that reason. An ad that has no file at
 * all (DOSYASIZ_NOTU) is read: its title is the whole ad (user decision, 15.12.2026).
 */
function okunmadanMi(uyeler: GrupUyesi[]): boolean {
  return uyeler.every((u) => {
    if ((u.ham.aciklama ?? "").includes(DOSYASIZ_NOTU)) return false;
    const h = u.ham.ham as { pdf?: unknown; takip?: unknown } | null | undefined;
    if (h?.pdf === false || h?.pdf === "false") return true;
    const notlar = Array.isArray(h?.takip) ? h.takip.map((k) => (k as { not?: unknown } | null)?.not) : [];
    const metin = notlar.reduce<string>((m, n) => (typeof n === "string" && n ? m.replace(n, "") : m), u.ham.aciklama ?? "");
    return metniOkunmadiMi(metin) || metin.includes(YALNIZ_BASLIK_NOTU);
  });
}

/**
 * What a new verdict does to a row's e-mail stamp, and the olcum keys that keep the stamp's
 * history across re-scores (each re-score replaces olcum).
 *
 * A re-score that lifts an ad she was sent as "bakmaya değer" to a strong match is news: her
 * mail called it weak (Zeytinburnu, 09.12.2026: 58 -> 80 once the women's posts without the
 * licence rule were read). The stamp is cleared ONCE so it goes out again with a note, and
 * kept in olcum.yukseldiDamga: if a later re-score drops the ad before that mail went out
 * (copies now re-score each other, a second pass, two copies arriving in one run), the
 * stamp comes back and the ad is not mailed twice. Never a lift when the announcement
 * already went out as a strong match (olcum.gucluGitti, sticky, on any copy), nor when she
 * applied to or turned down any copy: the site marks only the card's copy, and
 * worker/yenidenoku.ts skips such ads for the same reason.
 */
function damgaKarari(u: GrupUyesi, karar: string, duyuru: { gucluGitti: boolean; reddedildi: boolean; okunmadan: boolean }) {
  const onceki = u.onceki;
  const o = onceki?.olcum ?? {};
  const bekleyenDamga = typeof o.yukseldiDamga === "string" ? o.yukseldiDamga : null;
  const damga = onceki?.bildirildi ?? bekleyenDamga;
  const gecmis = Number(o.gecmisMaliyetUsd) || 0;
  // When the row first got a visible verdict: the site's "Yeni" and "… bulundu" read it
  // (app/kariyer/page.tsx bulunma). Set for a new row and for a hidden ("ele") row that
  // turns visible, kept across re-scores, also across an "ele" verdict in between. An ad
  // may be scored long after it was stored (daily cap, route down), so its storage time
  // alone would never show it as new. Rows visible before 15.12.2026 have none and fall
  // back to the storage time: a re-scored old ad is still not new. `gorulduydu` remembers
  // such a row through an "ele" verdict, so that it is not stamped as new when it returns.
  // A mail stamp proves the same for a row that fell to "ele" before the field existed
  // (only "bildir"/"ozet" rows are ever mailed).
  // A verdict given without any copy's text is not a visible one either: the site does not
  // list such an announcement (okunmadanMi). The row gets no stamp and carries `okunmadan`
  // instead; the first verdict on its text then stamps it, so the ad shows as new when it
  // enters the list (15.12.2026; the title-only verdict's stamp made it look days old).
  // `gorunmedi` carries that through an "ele" verdict on the text: the row was mailed
  // perhaps (a title-only "ozet"), but never listed, so a later visible verdict is its first.
  const gizliydi = o.okunmadan === true || o.gorunmedi === true;
  const eskiIlk = typeof o.ilk === "string" ? o.ilk : null;
  const gorulduydu =
    o.gorulduydu === true || (!!onceki && !gizliydi && !eskiIlk && (onceki.karar !== "ele" || !!damga || o.gucluGitti === true));
  const ilk = eskiIlk ?? (karar === "ele" || gorulduydu || duyuru.okunmadan ? null : new Date().toISOString());
  const kalici = {
    ...(duyuru.okunmadan ? { okunmadan: true } : gizliydi && karar === "ele" ? { gorunmedi: true } : {}),
    ...(gucluGittiMi(u) ? { gucluGitti: true } : {}),
    ...(gecmis ? { gecmisMaliyetUsd: gecmis } : {}),
    ...(Array.isArray(o.farkliKopyalar) ? { farkliKopyalar: o.farkliKopyalar } : {}),
    ...(ilk ? { ilk } : {}),
    ...(gorulduydu ? { gorulduydu: true } : {}),
  };
  if (damga && !duyuru.gucluGitti && !duyuru.reddedildi && karar === "bildir") {
    return { bildirildi: null, olcum: { ...kalici, yukseldi: true, yukseldiDamga: damga } };
  }
  // A stamp cleared for a lift whose mail has not gone out comes back once the lift is gone
  if (!onceki?.bildirildi && bekleyenDamga) return { bildirildi: bekleyenDamga, olcum: kalici };
  return { olcum: kalici };
}

/** Trial sources: stamped without a mail (worker/bildir.ts sessizleriAyikla), so no stamp of theirs counts */
const SESSIZ = new Set((process.env.SESSIZ_KAYNAKLAR ?? "").split(",").map((k) => k.trim()).filter(Boolean));

/** The row went out (or was marked as gone out) as a strong match; sticky across re-scores */
function gucluGittiMi(u: GrupUyesi): boolean {
  if (SESSIZ.has(u.ham.kaynak)) return false;
  return u.onceki?.olcum?.gucluGitti === true || (u.onceki?.karar === "bildir" && !!u.onceki.bildirildi);
}

/** Earlier cost of a copy that did not pay for this call: today's stays in today's cap */
function bugunMu(zaman: string | null | undefined): boolean {
  return !!zaman && zaman.slice(0, 10) === new Date().toISOString().slice(0, 10);
}

/** 2. ve 3. adım: filtre + model + eşleşme kaydı. Kayıtlı bir ilan için çalışır. */
async function puanlaVeKaydet(
  db: SupabaseClient,
  ilanId: string,
  ham: HamIlan,
  sistem: string,
  kapiSistem: string,
  filtre: FiltreProfili,
  ozet: DegerlendirmeOzeti,
  log: (m: string) => void,
  baglam: { kalanUsd: number },
  /** Yeniden puanlamada önceki ölçümün ücreti — günlük tavan hesabı bunu da sayar */
  oncekiMaliyetUsd = 0,
  /** Yeniden puanlamada önceki karar ve bildirim damgası */
  onceki?: OncekiSonuc,
  secenek: PuanlamaSecenegi = {}
) {
  const islenen = secenek.islenen ?? new Set<string>();
  islenen.add(ilanId);
  let kopyalar: GrupUyesi[] = secenek.bulunan ?? [];
  if (!secenek.bulunan && !secenek.grupsuz) {
    try {
      kopyalar = await kopyalariBul(db, ilanId, ham, filtre);
    } catch (e) {
      // Scored alone as before: the read-time grouping still shows one card
      log(`  ${(e as Error).message}; tek başına puanlanıyor: ${ham.baslik.slice(0, 60)}`);
    }
  }
  const uyeler: GrupUyesi[] = [{ id: ilanId, ham, oncekiMaliyetUsd, onceki }, ...kopyalar];
  // A copy she applied to, turned down or liked keeps its row as she left it (the trigger
  // is always written: a re-score flag must clear). Its text still helps the others.
  const yazilacak = uyeler.filter((u) => u.id === ilanId || !(u.onceki?.geriBildirim || u.onceki?.basvurdu));
  // Copies count as done only once their rows are written (a discarded call leaves them to their own turn)
  const yazildi = () => yazilacak.forEach((u) => islenen.add(u.id));
  if (kopyalar.length) log(`  ${uyeler.length} kopya birlikte puanlanıyor (${uyeler.map((u) => u.ham.kaynak).join(", ")}): ${ham.baslik.slice(0, 70)}`);
  const duyuru = {
    // An announcement that went out as a strong match through any copy is not news again
    gucluGitti: uyeler.some(gucluGittiMi),
    reddedildi: uyeler.some((u) => u.onceki?.geriBildirim === "ilgilenmedim" || u.onceki?.basvurdu),
    okunmadan: okunmadanMi(uyeler),
  };
  const simdi = new Date().toISOString();

  // A copy is dropped by the mechanical filter only when every copy is: one site's partial
  // text can lack exactly the önlisans post another copy shows. Each keeps its own reason.
  const elenmeler = uyeler.map((u) => sertFiltre(u.ham, filtre));
  if (elenmeler.every(Boolean)) {
    ozet.filtreElenen++;
    yazildi();
    // Copies that already hold a verdict keep it: a "Filtre:" row is deleted by the profile
    // PATCH on a city change, and with it the copy's mail stamp (it would be mailed again)
    for (const u of yazilacak.filter((x) => x.id === ilanId || !x.onceki)) {
      const damga = damgaKarari(u, "ele", duyuru);
      const odeyen = u.id === ilanId;
      // A call paid in this pass (second pass, "different call" answer) is recorded here
      const odenen = odeyen && !!secenek.odendi && u.oncekiMaliyetUsd > 0;
      const { error } = await db.from("kariyer_eslesmeler").upsert(
        {
          ilan_id: u.id,
          puan: 0,
          karar: "ele",
          gerekce: `Filtre: ${elenmeler[uyeler.indexOf(u)]}`,
          // A re-score must replace olcum, or its "yeniden" flag survives and the ad is
          // filtered again every run (10.12.2026: 34 ads re-filtered hourly). The earlier
          // cost is kept like the other branches do.
          ...(u.onceki || odenen
            ? {
                olcum: {
                  filtre: true,
                  ...damga.olcum,
                  ...(odeyen ? gecmiseYaz(u) : {}),
                  ...(odeyen && secenek.farkli ? { farkliKopyalar: secenek.farkli } : {}),
                },
              }
            : {}),
          ...(odenen ? { degerlendirildi: simdi } : {}),
          ...("bildirildi" in damga ? { bildirildi: damga.bildirildi } : {}),
        },
        { onConflict: "ilan_id" }
      );
      if (error) ozet.hatalar.push(`eşleşme: ${u.ham.baslik} — ${error.message}`);
      // The earlier passes' extraction cost is on this row now
      else if (odenen) secenek.odenecekCikarimlar?.forEach(cikarimOdendi);
    }
    return;
  }

  if (baglam.kalanUsd <= 0 && !secenek.odendi) {
    // Eşleşme yazılmıyor: ilan "yarım kalan" olarak durur, tavan sıfırlanınca puanlanır
    ozet.tavanBekleyen++;
    return;
  }

  // Public-sector sources skip the title gate: their titles carry little ("… Belediye
  // Başkanlığı: 4 memur alacak") and the gate dropped eligible zabıta/memur intakes that
  // the scorer rated 64-74 from another source (measured 12.11.2026). Volume is small and
  // the education filter above already removed lisans-only ads. Copies are found among
  // public non-İŞKUR sources only, all of them gate-free.
  const kapisiz = kopyalar.length > 0 || (KAPISIZ_KAYNAKLAR.has(ham.kaynak) && kamuIlaniMi(ham));
  const kapi = kapisiz ? { gecti: true, maliyetUsd: 0, model: "" } : await kapidanGecerMi(kapiSistem, ham);
  ozet.maliyetUsd += kapi.maliyetUsd;
  baglam.kalanUsd -= kapi.maliyetUsd;
  if (!kapi.gecti) {
    ozet.kapiElenen++;
    // "ele" olarak kaydediliyor ki aynı ilan bir daha kapıya bile gitmesin.
    // Gerekçe "Ön eleme:" ile başlıyor: profil değişince bu satırlar sıfırlanıyor
    // (app/api/kariyer/profil PATCH) — kapı eski profile göre karar vermişti.
    await db.from("kariyer_eslesmeler").upsert(
      {
        ilan_id: ilanId,
        puan: 0,
        karar: "ele",
        gerekce: "Ön eleme: başlık bu alana yakın görünmüyor, ilan okunmadı",
        degerlendirildi: new Date().toISOString(),
        olcum: { maliyetUsd: kapi.maliyetUsd, model: kapi.model, kapi: true, ...gecmiseYaz(uyeler[0]) },
      },
      { onConflict: "ilan_id" }
    );
    return;
  }

  // The announcement's extraction: posts, conditions and dates with quotes (stored by text).
  // Copies in a fixed order (by id), so the same copies give the same text, the same hash
  // and the stored extraction, whichever of them starts the scoring
  const sirali = [...uyeler].sort((a, b) => a.id.localeCompare(b.id));
  const ilanMesaji = kopyalar.length ? grupMetni(sirali.map((u) => u.ham)) : ilanMetni(ham);
  const grupIdleri = sirali.map((u) => u.id);
  const yeniden = !!onceki && !secenek.odendi;
  const puanla = async (mesaj: string) => {
    const cevap = await chatJsonOlculu<ModelCevabi>({
      mesajlar: [
        { role: "system", content: sistem },
        { role: "user", content: mesaj },
      ],
      // The ad goes whole (up to the 1,000,000-character safety ceiling, ~690k tokens), so
      // room for v2's long JSON after thinking, and time to read it: lib/ai.ts defaults
      // (8000 / 240 s) serve other features and stay; the largest output measured was 1,607
      // tokens, the largest input 41,948 tokens before the cut was lifted (12.12.2026)
      maxTokens: 8000,
      timeoutMs: 900_000,
      rol: "degerlendirme",
    });
    // Puan yoksa/sayı değilse bu bir cevap değil, hata: "ele" diye kalıcılaşmasın,
    // yarım kalan olarak yeniden denensin (denetim: {} cevabı puan 0 olmuştu)
    if (typeof cevap.veri.puan !== "number" || !Number.isFinite(cevap.veri.puan)) {
      throw new Error(`model puan vermedi (${JSON.stringify(cevap.veri).slice(0, 80)})`);
    }
    ozet.maliyetUsd += cevap.olcum.maliyetUsd ?? 0;
    baglam.kalanUsd -= cevap.olcum.maliyetUsd ?? 0;
    return cevap;
  };
  // The collectors' fixed first lines (İŞKUR Kamu / Kurum Dışı) are not ad text: with a
  // failed-download note behind them they passed 300 characters on a title-only ad.
  // Copies: the longest text counts (a stub copy beside a full one is not "no text")
  const metinUzunlugu = (a?: string) => (a ?? "").replace(ISKUR_KURUM_DISI_NOTU, "").replace(ISKUR_KAMU_ISARETI, "").trim().length;
  const enUzun = Math.max(...uyeler.map((u) => metinUzunlugu(u.ham.aciklama)));
  const atla = (): CikarimSonucu => ({ veri: null, maliyetUsd: 0, model: "", sn: 0, onbellek: false, ozet: cikarimOzeti(ilanMesaji), atlandi: true });

  // The extraction gate (see cikarimKurali): a stored extraction is free and always
  // used; otherwise the ad is scored on its text first and the extraction model reads it only if needed
  let metinCevabi: MetinCevabi | null = null;
  let cikarim: CikarimSonucu;
  let cikarimKapisi: { onPuan: number; kural: CikarimKurali } | null = null;
  const metinAnahtari = cikarimOzeti(`${sistem}\n${ilanMesaji}`);
  const kayitli = await kayitliCikarim(db, ilanMesaji, grupIdleri, log);
  if (kayitli) cikarim = kayitli;
  // Nothing to extract from a title-only ad
  else if (enUzun < KISA_ACIKLAMA) cikarim = atla();
  else {
    if (yeniden && cikarimBekletir()) {
      // This run's share of re-score extractions is used up, or the extraction route is
      // down: the flag stays, next run goes on (before the text-only call is paid for)
      ozet.cikarimBekleyen++;
      return;
    }
    const bekleyen = metinCevapBellegi.get(metinAnahtari);
    if (bekleyen && Date.now() - bekleyen.zaman < CIKARIM_YENIDEN_MS) {
      // Paid in an earlier run whose row was never written: counted now, not called again
      metinCevabi = bekleyen.cevap;
      ozet.maliyetUsd += metinCevabi.olcum.maliyetUsd ?? 0;
      baglam.kalanUsd -= metinCevabi.olcum.maliyetUsd ?? 0;
    } else {
      try {
        metinCevabi = await puanla(ilanMesaji);
      } catch (e) {
        ozet.hatalar.push(`model: ${ham.baslik} — ${(e as Error).message}`);
        return;
      }
    }
    const metinCagrisi = metinCevabi;
    const onPuan = Math.max(0, Math.min(100, Math.round(metinCagrisi.veri.puan as number)));
    if (kopyalar.length && metinCagrisi.veri.farkliDuyuru === true) {
      // The copies are another call: this answer is thrown away below and the ad is scored
      // alone, so the extraction model must not read the joined text first
      cikarim = atla();
    } else {
      // The text-only answer already read the deadline ilan.gov.tr leaves out: copies found
      // by that day are scored together now, before the extraction is paid for this copy's text alone
      if (!ham.sonBasvuru && !secenek.bulunan && !secenek.grupsuz) {
        const gun = makulTarih(metinCagrisi.veri.sonBasvuru);
        const tarihli = gun ? { ...ham, sonBasvuru: gun } : null;
        const bulunan = tarihli ? await kopyalariBul(db, ilanId, tarihli, filtre).catch(() => []) : [];
        if (tarihli && bulunan.length) {
          await db.from("kariyer_ilanlar").update({ son_basvuru: gun }).eq("id", ilanId);
          log(`  son başvuru ${gun} okundu, ilan başka sitelerdeki kopyalarıyla puanlanıyor: ${ham.baslik.slice(0, 70)}`);
          metinCevapBellegi.delete(metinAnahtari);
          await puanlaVeKaydet(db, ilanId, tarihli, sistem, kapiSistem, filtre, ozet, log, baglam, oncekiMaliyetUsd + (metinCagrisi.olcum.maliyetUsd ?? 0), onceki, {
            islenen,
            bulunan,
            odendi: true,
            odenecekCikarimlar: secenek.odenecekCikarimlar,
          });
          return;
        }
      }
      const oncedenGuclu = uyeler.some((u) => u.onceki?.karar === "bildir" || u.onceki?.karar === "ozet" || gucluGittiMi(u));
      const kural = cikarimKurali(onPuan, ilanMesaji, oncedenGuclu);
      cikarimKapisi = { onPuan, kural };
      if (kural === "yok") {
        log(`  metinle ${onPuan} puan, çıkarım gerekmedi: ${ham.baslik.slice(0, 70)}`);
        cikarim = atla();
      } else {
        log(`  metinle ${onPuan} puan, çıkarım yapılıyor (${kural}): ${ham.baslik.slice(0, 70)}`);
        const yeni = await yeniCikarim(db, ilanMesaji, grupIdleri, log, yeniden);
        if (!yeni) {
          // The row is not written (the flag stays); the paid answer waits for the next run
          metinCevapBellegi.set(metinAnahtari, { cevap: metinCagrisi, zaman: Date.now() });
          ozet.cikarimBekleyen++;
          return;
        }
        cikarim = yeni;
      }
    }
  }
  // A text-only answer that will not stand (an extraction is read beside the text next)
  const onMaliyet = metinCevabi && cikarim.veri ? metinCevabi.olcum.maliyetUsd ?? 0 : 0;
  ozet.maliyetUsd += cikarim.maliyetUsd;
  baglam.kalanUsd -= cikarim.maliyetUsd;
  // It reads the deadline ilan.gov.tr leaves out: with that day the ad may be a copy of
  // stored ones, found now instead of after a scoring call that would be thrown away
  if (cikarim.veri && !ham.sonBasvuru && !secenek.bulunan && !secenek.grupsuz) {
    const gun = makulTarih(cikarim.veri.sonBasvuru.tarih);
    const tarihli = gun ? { ...ham, sonBasvuru: gun } : null;
    const bulunan = tarihli ? await kopyalariBul(db, ilanId, tarihli, filtre).catch(() => []) : [];
    if (tarihli && bulunan.length) {
      await db.from("kariyer_ilanlar").update({ son_basvuru: gun }).eq("id", ilanId);
      log(`  son başvuru ${gun} okundu, ilan başka sitelerdeki kopyalarıyla puanlanıyor: ${ham.baslik.slice(0, 70)}`);
      // The cost travels with the next call from here
      await puanlaVeKaydet(db, ilanId, tarihli, sistem, kapiSistem, filtre, ozet, log, baglam, oncekiMaliyetUsd + cikarim.maliyetUsd + onMaliyet, onceki, {
        islenen,
        bulunan,
        odendi: true,
        odenecekCikarimlar: [...(secenek.odenecekCikarimlar ?? []), cikarim.ozet],
      });
      return;
    }
  }
  // What the extraction cost rides on the row that pays for this call (daily cap, cost page)
  const cikarimOlcumu = {
    ozet: cikarim.ozet.slice(0, 16),
    model: cikarim.model,
    maliyetUsd: cikarim.maliyetUsd,
    sn: cikarim.sn,
    onbellek: cikarim.onbellek,
    ...(cikarim.veri ? { kadro: cikarim.veri.kadrolar.length } : cikarim.atlandi ? { atlandi: true } : { hata: true }),
    ...(cikarimKapisi ? { onPuan: cikarimKapisi.onPuan, kapi: cikarimKapisi.kural } : {}),
  };

  try {
    // The text-only answer stands when no extraction came to be read beside it (the gate
    // found none was needed, or the call failed): the same message would be sent again
    const { veri, olcum: modelOlcumu } =
      metinCevabi && !cikarim.veri ? metinCevabi : await puanla(puanlamaMesaji(ilanMesaji, cikarim.veri, log));
    if (typeof veri.puan !== "number") throw new Error("model puan vermedi");
    const olcum = { ...modelOlcumu, maliyetUsd: (modelOlcumu.maliyetUsd ?? 0) + onMaliyet + cikarim.maliyetUsd, cikarim: cikarimOlcumu };
    const buCagri = olcum.maliyetUsd;

    // The model found the "copies" to be another call of the institution (different posts,
    // counts or ilan numbers): nothing is written from this message, the ad is scored alone
    if (kopyalar.length && veri.farkliDuyuru === true) {
      log(`  kopyalar farklı alım çıktı, tek başına puanlanıyor: ${ham.baslik.slice(0, 70)}`);
      await puanlaVeKaydet(db, ilanId, ham, sistem, kapiSistem, filtre, ozet, log, baglam, oncekiMaliyetUsd + buCagri, onceki, {
        islenen,
        grupsuz: true,
        farkli: kopyalar.map((k) => k.id),
        odendi: true,
        odenecekCikarimlar: [...(secenek.odenecekCikarimlar ?? []), cikarim.ozet],
      });
      return;
    }

    // ilan.gov.tr gives no deadline; the model reads it from the text. With that day the ad
    // may turn out to be a copy of stored ones: then this lone verdict is not written, and
    // the copies are scored together now, once (a failure there leaves the ad to the next
    // run, which finds the copies by the stored day)
    const sonBasvuru = !ham.sonBasvuru ? makulTarih(veri.sonBasvuru) : null;
    if (sonBasvuru) {
      await db.from("kariyer_ilanlar").update({ son_basvuru: sonBasvuru }).eq("id", ilanId);
    }
    if (sonBasvuru && !secenek.bulunan && !secenek.grupsuz) {
      const tarihli = { ...ham, sonBasvuru };
      const bulunan = await kopyalariBul(db, ilanId, tarihli, filtre).catch(() => []);
      if (bulunan.length) {
        log(`  son başvuru ${sonBasvuru} okundu, ilan başka sitelerdeki kopyalarıyla yeniden puanlanıyor: ${ham.baslik.slice(0, 70)}`);
        await puanlaVeKaydet(db, ilanId, tarihli, sistem, kapiSistem, filtre, ozet, log, baglam, oncekiMaliyetUsd + buCagri, onceki, {
          islenen,
          bulunan,
          odendi: true,
          odenecekCikarimlar: [...(secenek.odenecekCikarimlar ?? []), cikarim.ozet],
        });
        return;
      }
    }

    let puan = Math.max(0, Math.min(100, Math.round(veri.puan)));
    // No (or almost no) ad text: cap below the notify threshold. A title-only "6 memur
    // alacak" scored 74 while its full text asked for a bachelor's (12.11.2026); the cap
    // was 80, which could have paged the user for such an ad. Also in the prompt.
    // (enUzun: the longest copy's text, measured above)
    if (enUzun < KISA_ACIKLAMA && puan > ACIKLAMASIZ_TAVAN) puan = ACIKLAMASIZ_TAVAN;
    // Kırmızı bayrak puanı içine gizlenmez, tavan koyar: kritik ≤ 40, orta ≤ 74
    const risk = ILAN_GUVENILIRLIGI ? riskDogrula(veri.risk) : null;
    const uyarilar = ILAN_GUVENILIRLIGI ? dizi(veri.uyarilar).slice(0, 3) : [];
    puan = riskliPuan(puan, risk);
    const karar = kararVer(puan);
    const ek = ekDogrula(veri);
    ozet.degerlendirilen++;
    if (karar === "bildir") ozet.bildir++;
    if (karar === "ozet") ozet.ozet++;

    const grup = kopyalar.length ? uyeler.map((u) => u.id) : undefined;
    yazildi();
    for (const u of yazilacak) {
      const damga = damgaKarari(u, karar, duyuru);
      // The call is paid once, by the ad that triggered it; the copies point there and keep
      // their own earlier cost out of today's cap (gecmisMaliyetUsd, see bugunkuHarcama)
      const odeyen = u.id === ilanId;
      const { error } = await db.from("kariyer_eslesmeler").upsert(
        {
          ilan_id: u.id,
          puan,
          gerekce: metin(veri.gerekce) || null,
          uyusan: dizi(veri.uyusan),
          uyusmayan: dizi(veri.uyusmayan),
          risk,
          uyarilar,
          karar,
          // degerlendirildi açıkça: upsert güncellemede varsayılanı yenilemiyor,
          // yeniden puanlanan satır "bugün" sayılmazdı (günlük tavan + sıralama)
          degerlendirildi: simdi,
          // Prompt v2's practical fields ride in olcum (jsonb): no schema change needed
          olcum: {
            ...(odeyen ? olcum : { ...olcum, maliyetUsd: 0, grupBasi: ilanId }),
            ...damga.olcum,
            // Today's and earlier days' carried cost apart, for the payer as for the copies
            ...gecmiseYaz(u),
            ...(odeyen && secenek.farkli ? { farkliKopyalar: secenek.farkli } : {}),
            ...(ek ? { ek } : {}),
            ...(grup ? { grup } : {}),
            // A flagged re-score scored without the extraction because the route was down
            // (a second pass, or a new copy that must not wait): scored now, done again later
            // Since 15.12.2026 also the paying row of a NEW ad: the gate asked for an extraction
            // and the route was down, so its text-only score is not the last word
            ...(cikarim.gecici && (u.onceki?.olcum?.yeniden === true || u.id === ilanId) ? { yeniden: true } : {}),
          },
          // bildirildi only changes for a lift or for a lift taken back (damgaKarari)
          ...("bildirildi" in damga ? { bildirildi: damga.bildirildi } : {}),
        },
        { onConflict: "ilan_id" }
      );
      if (error) ozet.hatalar.push(`eşleşme: ${u.ham.baslik} — ${error.message}`);
      // The payer's row now carries the extraction's cost (and the earlier passes')
      else if (u.id === ilanId) {
        [cikarim.ozet, ...(secenek.odenecekCikarimlar ?? [])].forEach(cikarimOdendi);
        metinCevapBellegi.delete(metinAnahtari);
      }
    }
    log(`  ${String(puan).padStart(3)}  ${karar.padEnd(7)}  ${ham.baslik} (${ham.sehir ?? "-"})${sonBasvuru ? ` son başvuru ${sonBasvuru}` : ""}${risk ? ` ⚠ ${risk}: ${uyarilar.join(", ")}` : ""}`);
  } catch (e) {
    // Model düşerse ilan kayıtlı kalıyor ama eşleşmesi yok; bir sonraki koşu
    // yarimKalanlariTamamla ile yeniden dener.
    ozet.hatalar.push(`model: ${ham.baslik} — ${(e as Error).message}`);
    // The text-only call that the extraction replaced was paid and has no row yet: its cost waits
    // with the extraction's, which the next run reads from memory
    const bellek = onMaliyet ? cikarimBellegi.get(cikarim.ozet) : undefined;
    if (bellek) bellek.odenmemisUsd += onMaliyet;
  }
}

/**
 * A re-scored row's earlier cost split by day. What the row held before (maliyetUsd +
 * oncekiMaliyetUsd of its old olcum) moves to gecmisMaliyetUsd unless it was scored today:
 * the daily cap leaves gecmisMaliyetUsd out (it was not spent today) and the cost page still
 * counts it (app/api/maliyet). The rest stays oncekiMaliyetUsd and counts in today's cap:
 * a cost spent earlier today, and for the ad that pays for the call the calls of this pass
 * (a second pass carries them in oncekiMaliyetUsd). Until 13.12.2026 only copies were split
 * and the payer's earlier days counted in today's cap (audit).
 */
function gecmiseYaz(u: GrupUyesi): { gecmisMaliyetUsd?: number; oncekiMaliyetUsd?: number } {
  const eski = Number(u.onceki?.olcum?.gecmisMaliyetUsd) || 0;
  const dunku = u.onceki && !bugunMu(u.onceki.degerlendirildi) ? Math.min(u.oncekiMaliyetUsd, maliyetToplami(u.onceki.olcum)) : 0;
  const bugunku = u.oncekiMaliyetUsd - dunku;
  const gecmis = eski + dunku;
  return { ...(bugunku > 1e-9 ? { oncekiMaliyetUsd: bugunku } : {}), ...(gecmis ? { gecmisMaliyetUsd: gecmis } : {}) };
}

/** Yeni toplanan ilanlar: kaydet (tekilleştirerek), sonra puanla. */
export async function ilanlariDegerlendir(
  db: SupabaseClient,
  ilanlar: HamIlan[],
  profil: KariyerProfili,
  filtre: FiltreProfili,
  log: (m: string) => void
): Promise<DegerlendirmeOzeti> {
  const ozet = bosOzet();
  if (profilBosMu(profil)) {
    ozet.hatalar.push("profil boş — önce arayüzden profil oluşturulmalı");
    return ozet;
  }
  const sistem = await degerlendiriciKur(db, profil, filtre);
  const kapiSistem = onElemePrompt(profil);
  const butce = await butceyiKur(db, log);

  for (const gelen of ilanlar) {
    const sonBasvuru = kaynakTarihi(gelen.sonBasvuru);
    if (gelen.sonBasvuru && !sonBasvuru) log(`  kaynağın son başvuru tarihi yok sayıldı (${gelen.sonBasvuru}): ${gelen.baslik}`);
    const ham: HamIlan = { ...gelen, sonBasvuru };
    const { data: kayit, error: kayitHatasi } = await db
      .from("kariyer_ilanlar")
      .insert({
        kaynak: ham.kaynak,
        kaynak_id: ham.kaynakId ?? null,
        parmak_izi: parmakIzi(ham),
        baslik: ham.baslik,
        sirket: ham.sirket ?? null,
        sehir: ham.sehir ?? null,
        aciklama: ham.aciklama ?? null,
        url: ham.url ?? null,
        yayin_tarihi: ham.yayinTarihi?.slice(0, 10) ?? null, // sütun date; ISO zaman damgası da gelebiliyor
        son_basvuru: ham.sonBasvuru ?? null,
        ham: ham.ham ?? null,
      })
      .select("id")
      .single();

    if (kayitHatasi) {
      if (kayitHatasi.code === "23505") continue; // unique ihlali = zaten görülmüş
      ozet.hatalar.push(`kayıt: ${ham.baslik} — ${kayitHatasi.message}`);
      continue;
    }
    ozet.yeni++;
    await puanlaVeKaydet(db, kayit.id, ham, sistem, kapiSistem, filtre, ozet, log, butce);
  }
  if (ozet.tavanBekleyen) log(`günlük tavan ($${GUNLUK_TAVAN_USD}) doldu: ${ozet.tavanBekleyen} ilan yarın puanlanacak`);
  return ozet;
}

/** Koşu başında bir kez: bugün ne harcandı, tavana ne kaldı */
async function butceyiKur(db: SupabaseClient, log: (m: string) => void) {
  const harcanan = await bugunkuHarcama(db, log);
  const kalanUsd = GUNLUK_TAVAN_USD - harcanan;
  if (!Number.isFinite(harcanan)) log("günlük harcama okunamadı — puanlama bu koşuda durdu, toplama sürüyor");
  else if (kalanUsd <= 0) log(`günlük tavan dolu ($${harcanan.toFixed(2)} / $${GUNLUK_TAVAN_USD}) — bu koşuda puanlama yok`);
  return { kalanUsd };
}

/**
 * Eşleşmesi olmayan kayıtlı ilanlar: önceki koşuda model düşmüşse ya da
 * profil o sırada boşsa burada kalırlar. Her koşuda, kaynaklar tarandıktan ve
 * bildirimler gittikten sonra yeniden denenir (worker/ana.ts tekKosu).
 */
/** Unscored or flagged-for-rescore ads retried per run (YARIM_SINIRI env overrides) */
const YARIM_SINIRI = Number(process.env.YARIM_SINIRI) || 150;

export async function yarimKalanlariTamamla(
  db: SupabaseClient,
  profil: KariyerProfili,
  filtre: FiltreProfili,
  log: (m: string) => void,
  /** Time (ms) after which no re-score is started; the rest keep their flag for next run */
  bitis = Number.POSITIVE_INFINITY,
  /**
   * Start of this run (ms): unscored ads first seen since then are left to the next run.
   * Their scoring failed minutes ago in the scan (model timeout, extraction down); retrying
   * at once, with no time limit, paid twice and overran the hourly loop.
   */
  kosuBasi?: number
): Promise<DegerlendirmeOzeti> {
  const ozet = bosOzet();
  if (profilBosMu(profil)) return ozet;

  let sorgu = db
    .from("kariyer_ilanlar")
    .select("id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, ham, kariyer_eslesmeler(ilan_id)")
    .is("kariyer_eslesmeler", null)
    // An ad that already left its source is not worth a model call
    .is("kaldirildi", null)
    // Nor is a private-board ad whose filter/gate row a profile edit has reset
    .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU);
  if (kosuBasi) sorgu = sorgu.lt("gorulme", new Date(kosuBasi).toISOString());
  const { data } = await sorgu
    .order("gorulme", { ascending: false })
    // 25 per run left a 937-ad backlog after the 10.11.2026 credit outage (~37 h to
    // clear). Most are dropped by the cheap gate; the daily cost cap still applies.
    .limit(YARIM_SINIRI);
  const eslesmesizler = (data ?? []).map((r) => ({ ilan: r, oncekiMaliyetUsd: 0, onceki: undefined as OncekiSonuc | undefined }));
  // Re-scores have their own allowance: on 12.11.2026 a profile edit reset 1,218 gate rows
  // and the shared limit left 301 flagged re-scores waiting ~8 h. Since 13.12.2026 the
  // unscored ads go first (they were never scored at all: an ad the cap or a model error
  // held back is a new ad) and only re-scores are cut by run time and the new-ad share.
  const yenidenler = await yenidenPuanlanacaklar(db, YARIM_SINIRI);
  // After the flagged re-scores: these are already-scored rows too, but never read in full
  // A gate row flagged "yeniden" (worker/yenidenoku.ts) is in both queries: score it once
  const yenidenIdler = new Set(yenidenler.map((r) => r.ilan.id));
  const kapidakiler = (await kapidaKalanlar(db, YARIM_SINIRI)).filter((r) => !yenidenIdler.has(r.ilan.id));
  // Mixed ads the old education rule dropped as bachelor's-only, once (13.12.2026)
  const lisanstakiler = (await lisansFiltresindeKalanlar(db, filtre, YARIM_SINIRI, log)).filter((r) => !yenidenIdler.has(r.ilan.id));
  const liste = [...eslesmesizler, ...yenidenler, ...kapidakiler, ...lisanstakiler];
  if (!liste.length) return ozet;

  const butce = await butceyiKur(db, log);
  if (butce.kalanUsd <= 0) return ozet;
  log(
    `yarım kalan ${eslesmesizler.length} + yeniden puanlanacak ${yenidenler.length}` +
      `${kapidakiler.length ? ` + ön elemede kalmış ${kapidakiler.length}` : ""}` +
      `${lisanstakiler.length ? ` + lisans filtresinden dönen ${lisanstakiler.length}` : ""} ilan değerlendiriliyor`
  );
  const sistem = await degerlendiriciKur(db, profil, filtre);
  const kapiSistem = onElemePrompt(profil);
  // Copies scored together with an earlier ad of this list are not scored again
  const islenen = new Set<string>();
  const payUsd = GUNLUK_TAVAN_USD * YENI_ILAN_PAYI;
  let sureyeKalan = 0;
  let payaKalan = 0;
  for (const { ilan: r, oncekiMaliyetUsd, onceki } of liste) {
    if (islenen.has(r.id)) continue;
    // A re-score (flagged, gate or education-filter row) waits for next run with its flag
    // once the run's time is up or only the new ads' share of today's cap is left
    if (onceki && Date.now() >= bitis) {
      sureyeKalan++;
      continue;
    }
    if (onceki && butce.kalanUsd <= payUsd) {
      payaKalan++;
      continue;
    }
    const ham: HamIlan = {
      kaynak: r.kaynak as Kaynak,
      kaynakId: r.kaynak_id ?? undefined,
      baslik: r.baslik,
      sirket: r.sirket ?? undefined,
      sehir: r.sehir ?? undefined,
      aciklama: r.aciklama ?? undefined,
      url: r.url ?? undefined,
      sonBasvuru: r.son_basvuru ?? undefined,
      // sertFiltre reads it: follow-up notices (ham.tur) and attachments that were not read
      ham: r.ham ?? undefined,
    };
    await puanlaVeKaydet(db, r.id, ham, sistem, kapiSistem, filtre, ozet, log, butce, oncekiMaliyetUsd, onceki, { islenen });
  }
  if (ertelenenYeniden) log(`çıkarım yolu kapalıyken ${ertelenenYeniden} yeniden puanlama sonraki koşuya bırakıldı`);
  if (sureyeKalan) log(`koşu süresi doldu: ${sureyeKalan} yeniden puanlama sonraki koşuya bırakıldı`);
  if (payaKalan) {
    log(`günlük tavanın yeni ilan payı ($${payUsd.toFixed(2)}) korunuyor: ${payaKalan} yeniden puanlama sonraki koşuya bırakıldı`);
  }
  return ozet;
}

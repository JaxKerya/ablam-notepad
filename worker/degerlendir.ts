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
// still stored and scored here, nothing is hidden at write time.

import type { SupabaseClient } from "@supabase/supabase-js";
import { chatJsonOlculu } from "../lib/ai";
import {
  ekDogrula,
  ILAN_GUVENILIRLIGI,
  ISKUR_KAMU_KOSULU,
  kararVer,
  OZEL_KAYNAK_LISTESI,
  parmakIzi,
  profilBosMu,
  riskDogrula,
  riskliPuan,
  sertFiltre,
  type FiltreProfili,
  type HamIlan,
  type KariyerProfili,
  type Kaynak,
} from "../lib/kariyer";
import { degerlendirmePrompt, ilanMetni, onElemeMetni, onElemePrompt, PROMPT_V2, type SabitBilgiler } from "../lib/kariyer-prompts";
import { donemSirasi, durumDogrula } from "../lib/kpss-tercih";

export interface DegerlendirmeOzeti {
  yeni: number;
  filtreElenen: number;
  /** Ucuz ön eleme kapısında elenen (modele hiç gitmedi) */
  kapiElenen: number;
  /** Günlük tavan yüzünden puanlanmadan bekleyen */
  tavanBekleyen: number;
  degerlendirilen: number;
  bildir: number;
  ozet: number;
  maliyetUsd: number;
  hatalar: string[];
}

export const bosOzet = (): DegerlendirmeOzeti => ({
  yeni: 0, filtreElenen: 0, kapiElenen: 0, tavanBekleyen: 0, degerlendirilen: 0, bildir: 0, ozet: 0, maliyetUsd: 0, hatalar: [],
});

/** Sources that list public-sector hiring only; see the gate note in puanlaVeKaydet */
const KAPISIZ_KAYNAKLAR = new Set<string>(["ilangov", "kamuilan", "yerelyonetim", "kariyerkapisi", "iskurkamu", "adalet", "osym"]);
/** Below this many characters the ad text is a stub (title echo, search snippet, "metni okunamadı" note) */
const KISA_ACIKLAMA = 300;
const ACIKLAMASIZ_TAVAN = 70;

const GUNLUK_TAVAN_USD =Number(process.env.GUNLUK_MALIYET_USD) || 1;

/** Bugün (UTC) kaydedilmiş eşleşmelerin toplam model ücreti */
async function bugunkuHarcama(db: SupabaseClient): Promise<number> {
  const gun = new Date().toISOString().slice(0, 10);
  const { data, error } = await db
    .from("kariyer_eslesmeler")
    .select("maliyetUsd:olcum->maliyetUsd, onceki:olcum->oncekiMaliyetUsd")
    .gte("degerlendirildi", `${gun}T00:00:00Z`)
    .limit(2000);
  // Okunamıyorsa "sıfır harcandı" değil "bilinmiyor": tavan dolu say, toplama sürsün
  if (error) return Number.POSITIVE_INFINITY;
  // Yeniden puanlanan satır eski ücretini de taşır; ikisi birden sayılır
  return (data ?? []).reduce(
    (t, r) => t + (Number((r as { maliyetUsd?: unknown }).maliyetUsd) || 0) + (Number((r as { onceki?: unknown }).onceki) || 0),
    0
  );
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
    .select("ilan_id, olcum, karar, bildirildi, kariyer_ilanlar!inner(id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru)")
    // Public-sector ads only: a flagged private-board ad is not worth a model call
    .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
    .eq("olcum->>yeniden", "true")
    .limit(sinir);
  return (data ?? []).flatMap((r) => {
    const i = (Array.isArray(r.kariyer_ilanlar) ? r.kariyer_ilanlar[0] : r.kariyer_ilanlar) as {
      id: string; kaynak: string; kaynak_id: string | null; baslik: string; sirket: string | null;
      sehir: string | null; aciklama: string | null; url: string | null; son_basvuru: string | null;
    } | null;
    if (!i) return [];
    const o = (r.olcum ?? {}) as { maliyetUsd?: number; oncekiMaliyetUsd?: number };
    return [
      {
        ilan: i,
        oncekiMaliyetUsd: (Number(o.maliyetUsd) || 0) + (Number(o.oncekiMaliyetUsd) || 0),
        onceki: { karar: r.karar as string, bildirildi: r.bildirildi as string | null } as OncekiSonuc,
      },
    ];
  });
}

/** The verdict a re-scored row had before; see `yukseldi` in puanlaVeKaydet */
interface OncekiSonuc {
  karar: string;
  bildirildi: string | null;
}

interface ModelCevabi {
  puan?: unknown;
  gerekce?: unknown;
  uyusan?: unknown;
  uyusmayan?: unknown;
  /** Modelin ilan metninden okuduğu son başvuru tarihi, YYYY-AA-GG; yoksa null */
  sonBasvuru?: unknown;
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
  // Age is only in her own words ("26 yaşında"), so it is read from the profile summary
  const yas = Number(/(\d{2})\s*yaşında/i.exec(profil.ozet)?.[1]);
  if (sabit && yas >= 15 && yas <= 70) sabit.yas = yas;
  return degerlendirmePrompt(profil, await olumsuzOrnekler(db), filtre, sabit);
}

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
  onceki?: OncekiSonuc
) {
  const elenme = sertFiltre(ham, filtre);
  if (elenme) {
    ozet.filtreElenen++;
    await db.from("kariyer_eslesmeler").upsert(
      {
        ilan_id: ilanId,
        puan: 0,
        karar: "ele",
        gerekce: `Filtre: ${elenme}`,
        // A re-score must replace olcum, or its "yeniden" flag survives and the ad is
        // filtered again every run (10.12.2026: 34 ads re-filtered hourly). The earlier
        // cost is kept like the other branches do.
        ...(onceki ? { olcum: { filtre: true, ...(oncekiMaliyetUsd ? { oncekiMaliyetUsd } : {}) } } : {}),
      },
      { onConflict: "ilan_id" }
    );
    return;
  }

  if (baglam.kalanUsd <= 0) {
    // Eşleşme yazılmıyor: ilan "yarım kalan" olarak durur, tavan sıfırlanınca puanlanır
    ozet.tavanBekleyen++;
    return;
  }

  // Public-sector sources skip the title gate: their titles carry little ("… Belediye
  // Başkanlığı: 4 memur alacak") and the gate dropped eligible zabıta/memur intakes that
  // the scorer rated 64-74 from another source (measured 12.11.2026). Volume is small and
  // the education filter above already removed lisans-only ads.
  const kapi = KAPISIZ_KAYNAKLAR.has(ham.kaynak) ? { gecti: true, maliyetUsd: 0, model: "" } : await kapidanGecerMi(kapiSistem, ham);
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
        olcum: { maliyetUsd: kapi.maliyetUsd, model: kapi.model, kapi: true, ...(oncekiMaliyetUsd ? { oncekiMaliyetUsd } : {}) },
      },
      { onConflict: "ilan_id" }
    );
    return;
  }

  try {
    const { veri, olcum } = await chatJsonOlculu<ModelCevabi>({
      mesajlar: [
        { role: "system", content: sistem },
        { role: "user", content: ilanMetni(ham) },
      ],
      maxTokens: 2000,
      rol: "degerlendirme",
    });
    // Puan yoksa/sayı değilse bu bir cevap değil, hata: "ele" diye kalıcılaşmasın,
    // yarım kalan olarak yeniden denensin (denetim: {} cevabı puan 0 olmuştu)
    if (typeof veri.puan !== "number" || !Number.isFinite(veri.puan)) {
      throw new Error(`model puan vermedi (${JSON.stringify(veri).slice(0, 80)})`);
    }
    let puan = Math.max(0, Math.min(100, Math.round(veri.puan)));
    // No (or almost no) ad text: cap below the notify threshold. A title-only "6 memur
    // alacak" scored 74 while its full text asked for a bachelor's (12.11.2026); the cap
    // was 80, which could have paged the user for such an ad. Also in the prompt.
    if ((ham.aciklama?.length ?? 0) < KISA_ACIKLAMA && puan > ACIKLAMASIZ_TAVAN) puan = ACIKLAMASIZ_TAVAN;
    // Kırmızı bayrak puanı içine gizlenmez, tavan koyar: kritik ≤ 40, orta ≤ 74
    const risk = ILAN_GUVENILIRLIGI ? riskDogrula(veri.risk) : null;
    const uyarilar = ILAN_GUVENILIRLIGI ? dizi(veri.uyarilar).slice(0, 3) : [];
    puan = riskliPuan(puan, risk);
    const karar = kararVer(puan);
    const ek = ekDogrula(veri);
    // A re-score that lifts an ad she was sent as "bakmaya değer" to a strong match is news:
    // her mail called it weak (Zeytinburnu, 09.12.2026: 58 -> 80 once the women's posts
    // without the licence rule were read). The stamp is cleared ONCE so it goes out again
    // with a note; a strong match stays sent, and nothing is cleared on a drop.
    const yukseldi = !!onceki?.bildirildi && onceki.karar !== "bildir" && karar === "bildir";
    ozet.degerlendirilen++;
    ozet.maliyetUsd += olcum.maliyetUsd ?? 0;
    baglam.kalanUsd -= olcum.maliyetUsd ?? 0;
    if (karar === "bildir") ozet.bildir++;
    if (karar === "ozet") ozet.ozet++;

    const { error } = await db.from("kariyer_eslesmeler").upsert(
      {
        ilan_id: ilanId,
        puan,
        gerekce: metin(veri.gerekce) || null,
        uyusan: dizi(veri.uyusan),
        uyusmayan: dizi(veri.uyusmayan),
        risk,
        uyarilar,
        karar,
        // degerlendirildi açıkça: upsert güncellemede varsayılanı yenilemiyor,
        // yeniden puanlanan satır "bugün" sayılmazdı (günlük tavan + sıralama)
        degerlendirildi: new Date().toISOString(),
        // Prompt v2's practical fields ride in olcum (jsonb): no schema change needed
        olcum: { ...olcum, ...(oncekiMaliyetUsd ? { oncekiMaliyetUsd } : {}), ...(ek ? { ek } : {}), ...(yukseldi ? { yukseldi: true } : {}) },
        // bildirildi'ye dokunulmuyor (daha önce e-postalanmışsa yine gönderilmez); tek istisna yukseldi
        ...(yukseldi ? { bildirildi: null } : {}),
      },
      { onConflict: "ilan_id" }
    );
    if (error) ozet.hatalar.push(`eşleşme: ${ham.baslik} — ${error.message}`);

    const sonBasvuru = !ham.sonBasvuru ? makulTarih(veri.sonBasvuru) : null;
    if (sonBasvuru) {
      await db.from("kariyer_ilanlar").update({ son_basvuru: sonBasvuru }).eq("id", ilanId);
    }
    log(`  ${String(puan).padStart(3)}  ${karar.padEnd(7)}  ${ham.baslik} (${ham.sehir ?? "-"})${sonBasvuru ? ` son başvuru ${sonBasvuru}` : ""}${risk ? ` ⚠ ${risk}: ${uyarilar.join(", ")}` : ""}`);
  } catch (e) {
    // Model düşerse ilan kayıtlı kalıyor ama eşleşmesi yok; bir sonraki koşu
    // yarimKalanlariTamamla ile yeniden dener.
    ozet.hatalar.push(`model: ${ham.baslik} — ${(e as Error).message}`);
  }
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
  const harcanan = await bugunkuHarcama(db);
  const kalanUsd = GUNLUK_TAVAN_USD - harcanan;
  if (!Number.isFinite(harcanan)) log("günlük harcama okunamadı — puanlama bu koşuda durdu, toplama sürüyor");
  else if (kalanUsd <= 0) log(`günlük tavan dolu ($${harcanan.toFixed(2)} / $${GUNLUK_TAVAN_USD}) — bu koşuda puanlama yok`);
  return { kalanUsd };
}

/**
 * Eşleşmesi olmayan kayıtlı ilanlar: önceki koşuda model düşmüşse ya da
 * profil o sırada boşsa burada kalırlar. Her koşunun başında yeniden denenir.
 */
/** Unscored or flagged-for-rescore ads retried per run (YARIM_SINIRI env overrides) */
const YARIM_SINIRI = Number(process.env.YARIM_SINIRI) || 150;

export async function yarimKalanlariTamamla(
  db: SupabaseClient,
  profil: KariyerProfili,
  filtre: FiltreProfili,
  log: (m: string) => void
): Promise<DegerlendirmeOzeti> {
  const ozet = bosOzet();
  if (profilBosMu(profil)) return ozet;

  const { data } = await db
    .from("kariyer_ilanlar")
    .select("id, kaynak, kaynak_id, baslik, sirket, sehir, aciklama, url, son_basvuru, kariyer_eslesmeler(ilan_id)")
    .is("kariyer_eslesmeler", null)
    // An ad that already left its source is not worth a model call
    .is("kaldirildi", null)
    // Nor is a private-board ad whose filter/gate row a profile edit has reset
    .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU)
    .order("gorulme", { ascending: false })
    // 25 per run left a 937-ad backlog after the 10.11.2026 credit outage (~37 h to
    // clear). Most are dropped by the cheap gate; the daily cost cap still applies.
    .limit(YARIM_SINIRI);
  const eslesmesizler = (data ?? []).map((r) => ({ ilan: r, oncekiMaliyetUsd: 0, onceki: undefined as OncekiSonuc | undefined }));
  // Re-scores go FIRST and have their own allowance: they are ads that already scored
  // 25+, while the unscored backlog is mostly gate fodder. On 12.11.2026 a profile edit
  // reset 1,218 gate rows and the shared limit left 301 flagged re-scores waiting ~8 h.
  const yenidenler = await yenidenPuanlanacaklar(db, YARIM_SINIRI);
  const liste = [...yenidenler, ...eslesmesizler];
  if (!liste.length) return ozet;

  const butce = await butceyiKur(db, log);
  if (butce.kalanUsd <= 0) return ozet;
  log(`yarım kalan ${eslesmesizler.length} + yeniden puanlanacak ${yenidenler.length} ilan değerlendiriliyor`);
  const sistem = await degerlendiriciKur(db, profil, filtre);
  const kapiSistem = onElemePrompt(profil);
  for (const { ilan: r, oncekiMaliyetUsd, onceki } of liste) {
    const ham: HamIlan = {
      kaynak: r.kaynak as Kaynak,
      kaynakId: r.kaynak_id ?? undefined,
      baslik: r.baslik,
      sirket: r.sirket ?? undefined,
      sehir: r.sehir ?? undefined,
      aciklama: r.aciklama ?? undefined,
      url: r.url ?? undefined,
      sonBasvuru: r.son_basvuru ?? undefined,
    };
    await puanlaVeKaydet(db, r.id, ham, sistem, kapiSistem, filtre, ozet, log, butce, oncekiMaliyetUsd, onceki);
  }
  return ozet;
}

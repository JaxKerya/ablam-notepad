// Ablam Kariyer — tarayıcı. VPS'te çalışır, arayüzle yalnızca veritabanı üzerinden konuşur.
//
//   npm run kariyer:tara            tek koşu, çıkar
//   npm run kariyer:tara -- --dongu  sürekli (TARAMA_ARALIGI_DK, varsayılan 60)
//
// Her koşu:
//   1. profil ve filtreleri oku
//   2. önceki koşudan yarım kalan değerlendirmeleri tamamla
//   3. kaynakları sırayla tara (aşağıdaki KAYNAKLAR listesi)
//   4. yeni ilanları kaydet, filtrele, puanla
//   5. bildirimleri gönder
//   6. her kaynağın koşusunu kariyer_taramalar'a yaz — kırılırsa hata satırı ve uyarı
//
// Kaynaklar birbirinden bağımsız: biri düşerse diğerleri koşar.
//
// Only official public-sector sites are scanned (user decision, 08.12.2026). The
// private job boards (LinkedIn, Jooble, Careerjet, İş Bul, Eleman.net) were removed
// from the list below; their adapters are still in worker/kaynaklar/ should they
// ever return. See OZEL_SEKTOR_KAYNAKLARI in lib/kariyer.ts.
//
// Ortam değişkenleri Next.js ile aynı .env.local'dan geliyor:
//   node --env-file=.env.local  (bkz. package.json)

import type { SupabaseClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "../lib/supabase-server";
import { BOS_PROFIL, onlisansProfiliMi, profilBosMu, profilDogrula, sehirleriDogrula, type FiltreProfili, type HamIlan, type KariyerProfili, type Kaynak } from "../lib/kariyer";
import { iskurTara } from "./kaynaklar/iskur";
import { ilangovTara } from "./kaynaklar/ilangov";
import { kariyerKapisiTara } from "./kaynaklar/kariyerkapisi";
import { kamuIlanTara } from "./kaynaklar/kamuilan";
import { yerelYonetimTara } from "./kaynaklar/yerelyonetim";
import { adaletTara } from "./kaynaklar/adalet";
import { osymTara } from "./kaynaklar/osym";
import { iskurKamuTara } from "./kaynaklar/iskurkamu";
import { bosOzet, cikarimSayaciniSifirla, ilanlariDegerlendir, yarimKalanlariTamamla, type DegerlendirmeOzeti } from "./degerlendir";
import { bildirimleriGonder, gelistiriciyeUyar, kirilmaUyarisi, sessizSifirUyarisi } from "./bildir";
import { kpssDuyurulariniIsle, kpssSonuclariniIsle } from "./kpss/yukle";
import { tekrarOkunacaklar, tekrarOkunanlariYaz } from "./yenidenoku";

/**
 * Lines of this run that say a safety ceiling left ad content out ("GUVENLIK_TAVANI": 1M
 * characters of ad text, 40 files / 20 scans / 30 min per ad, 100 MiB per file). No real ad
 * should reach one, so each run's lines are mailed to the developer (tavanUyarisi).
 */
const tavanSatirlari = new Set<string>();
const tavanSatiriMi = (m: unknown) => typeof m === "string" && m.includes("GUVENLIK_TAVANI");
const log = (m: string) => {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  if (tavanSatiriMi(m)) tavanSatirlari.add(m);
};
// guvenlikTavaninaKes and aciklamaKur log through console.warn when no log is passed
const ilkUyari = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (tavanSatiriMi(args[0])) tavanSatirlari.add(args[0] as string);
  ilkUyari(...args);
};

async function tavanUyarisi() {
  if (!tavanSatirlari.size) return;
  const satirlar = [...tavanSatirlari];
  tavanSatirlari.clear();
  const metin =
    `Bu koşuda ${satirlar.length} kez bir güvenlik tavanı ilan içeriğini dışarıda bıraktı. ` +
    `Tavanlar gerçek ilanların ulaşmaması gereken teknik sınırlar; metinde "kısaltıldı/okunamadı" işareti var, ` +
    `puanlayıcı eksik olduğunu biliyor.\n\n${satirlar.slice(0, 40).join("\n")}` +
    (satirlar.length > 40 ? `\n… ve ${satirlar.length - 40} satır daha` : "");
  if (!(await gelistiriciyeUyar("Ablam Kariyer: güvenlik tavanına takılan ilan içeriği", metin))) {
    console.log("[kariyer] UYARI_EPOSTA tanımlı değil; güvenlik tavanı uyarısı gönderilmedi");
  }
}

type Db = SupabaseClient;

interface Profil {
  profil: KariyerProfili;
  filtre: FiltreProfili;
  bildirimEposta: string | null;
}

interface TaramaBaglami {
  /** Boş = her yer. Kaynaklar her şehri ayrı arar. */
  sehirler: string[];
  bilinenKimlikler: Set<string>;
  /** Stored ads left out of bilinenKimlikler so that their text is read again (yenidenoku.ts) */
  tekrar: ReadonlySet<string>;
  log: (m: string) => void;
}

interface KaynakSonucu {
  ilanlar: HamIlan[];
  gorulen: number;
  /**
   * Every ID the source reported in this scan, known ones included. Only set by
   * sources whose scan covers their whole live pool for the profile (Careerjet);
   * left undefined when the scan was partial (a term failed, a page was full).
   */
  tumKimlikler?: string[];
  /** Terms this scan searched; stored ads found by another term are not judged */
  arananlar?: string[];
  /** Partial failure worth showing on the scan record (e.g. "8/12 terim düştü: HTTP 429") */
  uyari?: string;
  /** ÖSYM only: KPSS results announcements, read into Tercih Rehberi (kpssSonuclariniIsle) */
  sonucDuyurulari?: { donem: string; url: string }[];
}

interface KaynakTanimi {
  ad: Kaynak;
  etiket: string;
  /** Koşamayacaksa sebebi (anahtar yok gibi); null = hazır */
  hazir?: () => string | null;
  /** İki başarılı tarama arası en az kaç dakika geçmeli (boş = her koşuda) */
  enAzAralikDk?: number;
  tara: (b: TaramaBaglami) => Promise<KaynakSonucu>;
}

/** İŞKUR il listesi büyük harf: "İstanbul" -> "İSTANBUL" */
const iskurIlleri = (sehirler: string[]) => sehirler.map((s) => s.toLocaleUpperCase("tr"));

const KAYNAKLAR: KaynakTanimi[] = [
  {
    ad: "iskur",
    etiket: "İŞKUR",
    // Chromium sürüyor, şehir başına bir arama (yalnız "Kamu" işyerleri); İŞKUR günde bir-iki kez değişir
    enAzAralikDk: Number(process.env.ISKUR_ARALIK_DK) || 360,
    tara: (b) => iskurTara({ iller: iskurIlleri(b.sehirler), bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "ilangov",
    etiket: "ilan.gov.tr",
    // The list service answers only the site's own pages since 24.09.2026, so the
    // adapter reads them in a real browser (see ilangov.ts). Re-enabled 14.11.2026.
    enAzAralikDk: Number(process.env.ILANGOV_ARALIK_DK) || 360,
    tara: (b) => ilangovTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "kariyerkapisi",
    etiket: "Kariyer Kapısı",
    tara: (b) => kariyerKapisiTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "kamuilan",
    etiket: "Kamu İlan",
    // One page plus a PDF per new announcement; the list changes a few times a day
    enAzAralikDk: Number(process.env.KAMUILAN_ARALIK_DK) || 180,
    tara: (b) => kamuIlanTara({ bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "yerelyonetim",
    etiket: "Yerel Yönetimler",
    // List pages + detail + attachment per announcement in the profile's cities
    enAzAralikDk: Number(process.env.YERELYONETIM_ARALIK_DK) || 180,
    tara: (b) => yerelYonetimTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "adalet",
    etiket: "Adalet Bakanlığı",
    // Zabıt/icra katibi intakes: 3-5 a year, one 450 KB list page per run
    enAzAralikDk: Number(process.env.ADALET_ARALIK_DK) || 360,
    tara: (b) => adaletTara({ bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "osym",
    etiket: "ÖSYM",
    // Watches for KPSS tercih/placement rounds: 2-3 a year, one list page per run
    enAzAralikDk: Number(process.env.OSYM_ARALIK_DK) || 360,
    tara: (b) => osymTara({ bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
  },
  {
    ad: "iskurkamu",
    etiket: "İŞKUR Kamu İlanları",
    // İŞKUR's separate "Kamu Memur Alım İlanları" section, read with a real browser
    // like the İŞKUR job search. One page per province with announcements, plus a
    // PDF per new announcement (15 per run).
    enAzAralikDk: Number(process.env.ISKURKAMU_ARALIK_DK) || 360,
    tara: (b) => iskurKamuTara({ bilinenKimlikler: b.bilinenKimlikler, tekrar: b.tekrar, log: b.log }),
  },
];

async function profiliOku(db: Db): Promise<Profil> {
  const { data, error } = await db
    .from("kariyer_profil")
    .select("profil, sehirler, uzaktan_olur, bildirim_eposta")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(`profil okunamadı: ${error.message}`);
  const profil = data?.profil ? profilDogrula(data.profil) : BOS_PROFIL;
  return {
    profil,
    filtre: {
      sehirler: sehirleriDogrula(data?.sehirler),
      uzaktan_olur: data?.uzaktan_olur ?? true,
      onlisans: onlisansProfiliMi(profil),
    },
    bildirimEposta: data?.bildirim_eposta ?? null,
  };
}

function ozetBirlestir(a: DegerlendirmeOzeti, b: DegerlendirmeOzeti): DegerlendirmeOzeti {
  return {
    yeni: a.yeni + b.yeni,
    filtreElenen: a.filtreElenen + b.filtreElenen,
    kapiElenen: a.kapiElenen + b.kapiElenen,
    tavanBekleyen: a.tavanBekleyen + b.tavanBekleyen,
    cikarimBekleyen: a.cikarimBekleyen + b.cikarimBekleyen,
    degerlendirilen: a.degerlendirilen + b.degerlendirilen,
    bildir: a.bildir + b.bildir,
    ozet: a.ozet + b.ozet,
    maliyetUsd: a.maliyetUsd + b.maliyetUsd,
    hatalar: [...a.hatalar, ...b.hatalar],
  };
}

/** Kaynağın son başarılı taraması şu kadar dakikadan yeniyse atla */
async function yakinZamandaTarandiMi(db: Db, kaynak: Kaynak, dk: number): Promise<boolean> {
  const { data } = await db
    .from("kariyer_taramalar")
    .select("bitis")
    .eq("kaynak", kaynak)
    .is("hata", null)
    .not("bitis", "is", null)
    .order("bitis", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data?.bitis) return false;
  return Date.now() - new Date(data.bitis).getTime() < dk * 60_000;
}

/** Kaynakta daha önce görülen kimlikler — detayı yeniden çekilmesin */
async function bilinenKimlikleriOku(db: Db, kaynak: Kaynak): Promise<Set<string>> {
  const { data } = await db
    .from("kariyer_ilanlar")
    .select("kaynak_id")
    .eq("kaynak", kaynak)
    .not("kaynak_id", "is", null)
    .order("gorulme", { ascending: false })
    .limit(2000);
  return new Set((data ?? []).map((r) => r.kaynak_id as string));
}

/**
 * Stamps ads that are no longer in the source's complete result set as removed
 * (kaldirildi) and clears the stamp on ones that came back. See
 * db/kariyer-kaldirildi.sql for why absence means a dead link (Careerjet).
 * Before that column exists the update fails; it is logged and skipped.
 */
async function kaybolanlariIsaretle(db: Db, kaynak: Kaynak, tumKimlikler: string[], arananlar?: string[]): Promise<void> {
  // An empty complete scan is more likely an API hiccup than every ad vanishing
  if (!tumKimlikler.length) return;
  const gorulen = new Set(tumKimlikler);
  const kapsam = arananlar ? new Set(arananlar) : null;
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select("id, kaynak_id, kaldirildi, aranan:ham->>aranan")
    .eq("kaynak", kaynak)
    .not("kaynak_id", "is", null)
    .limit(5000);
  if (error) {
    log(`kaldırılan ilan denetimi atlandı (${kaynak}): ${error.message}`);
    return;
  }
  const satirlar = (data ?? []) as { id: string; kaynak_id: string; kaldirildi: string | null; aranan: string | null }[];
  // A row whose term left the profile could still be live; it was not searched, so it is
  // not judged. Rows stored before the term was recorded (aranan null) are judged.
  const arandi = (r: (typeof satirlar)[number]) => !kapsam || !r.aranan || kapsam.has(r.aranan);
  const kaybolan = satirlar.filter((r) => !r.kaldirildi && !gorulen.has(r.kaynak_id) && arandi(r)).map((r) => r.id);
  const donen = satirlar.filter((r) => r.kaldirildi && gorulen.has(r.kaynak_id)).map((r) => r.id);
  const yaz = async (idler: string[], deger: string | null) => {
    for (let i = 0; i < idler.length; i += 100) {
      const { error: e } = await db.from("kariyer_ilanlar").update({ kaldirildi: deger }).in("id", idler.slice(i, i + 100));
      if (e) throw new Error(e.message);
    }
  };
  try {
    await yaz(kaybolan, new Date().toISOString());
    await yaz(donen, null);
  } catch (e) {
    log(`kaldırılan ilan işaretlenemedi (${kaynak}): ${(e as Error).message}`);
    return;
  }
  if (kaybolan.length || donen.length) log(`${kaynak}: ${kaybolan.length} ilan kaynakta kaldırılmış, ${donen.length} geri döndü`);
}

/**
 * Tek kaynağın koşusu: kariyer_taramalar satırı, tarama, değerlendirme, satırı
 * kapatma. Hata burada yakalanır — kaynak düşünce koşu değil, o kaynak düşer.
 */
async function kaynagiKos(db: Db, k: KaynakTanimi, profil: KariyerProfili, filtre: FiltreProfili): Promise<DegerlendirmeOzeti> {
  const engel = k.hazir?.();
  if (engel) {
    log(`${k.etiket}: atlandı (${engel})`);
    return bosOzet();
  }
  if (k.enAzAralikDk && (await yakinZamandaTarandiMi(db, k.ad, k.enAzAralikDk))) {
    log(`${k.etiket}: son ${k.enAzAralikDk} dk içinde tarandı, atlandı`);
    return bosOzet();
  }

  const { data: tarama } = await db.from("kariyer_taramalar").insert({ kaynak: k.ad }).select("id").single();
  const kapat = (alanlar: Record<string, unknown>) =>
    tarama ? db.from("kariyer_taramalar").update({ bitis: new Date().toISOString(), ...alanlar }).eq("id", tarama.id) : Promise.resolve();

  try {
    const bilinenKimlikler = await bilinenKimlikleriOku(db, k.ad);
    // Ads whose text could not be read are read again once a day (yenidenoku.ts): to the
    // source they are unknown. Best effort, the scan itself must not depend on it.
    const tekrar = await tekrarOkunacaklar(db, k.ad, filtre).catch((h) => {
      log(`${k.etiket}: ${(h as Error).message}`);
      return new Map() as Awaited<ReturnType<typeof tekrarOkunacaklar>>;
    });
    for (const kimlik of tekrar.keys()) bilinenKimlikler.delete(kimlik);
    const sonuc = await k.tara({ sehirler: filtre.sehirler, bilinenKimlikler, tekrar: new Set(tekrar.keys()), log });
    const yeniIlanlar = sonuc.ilanlar.filter((i) => !i.kaynakId || !tekrar.has(i.kaynakId));
    log(`${k.etiket}: ${sonuc.gorulen} görüldü, ${yeniIlanlar.length} yeni`);
    if (tekrar.size) {
      const iyilesen = await tekrarOkunanlariYaz(db, tekrar, sonuc.ilanlar, log).catch((h) => {
        log(`${k.etiket}: yeniden okunan metinler yazılamadı: ${(h as Error).message}`);
        return 0;
      });
      log(`${k.etiket}: metni eksik ${tekrar.size} ilan yeniden denendi, ${iyilesen} tanesi okundu`);
    }
    // A new "KPSS-<year>/<n> … Tercih Kılavuzu ve Tablolar" announcement: load its tables for the
    // Tercih Rehberi page. Catches and logs its own failures, so the scan goes on either way.
    if (k.ad === "osym") await kpssDuyurulariniIsle(db, yeniIlanlar, log);
    // A round's results ("en küçük ve en büyük puanlar"): merged into the stored round automatically
    if (k.ad === "osym" && sonuc.sonucDuyurulari?.length) await kpssSonuclariniIsle(db, sonuc.sonucDuyurulari, log);
    if (sonuc.tumKimlikler) await kaybolanlariIsaretle(db, k.ad, sonuc.tumKimlikler, sonuc.arananlar);

    const ozet = await ilanlariDegerlendir(db, yeniIlanlar, profil, filtre, log);
    await kapat({
      bulunan: sonuc.gorulen,
      yeni: ozet.yeni,
      hata: [sonuc.uyari, ...ozet.hatalar.slice(0, 5)].filter(Boolean).join(" | ") || null,
    });
    if (!sonuc.gorulen) await sessizSifirUyarisi(db, k.ad, k.etiket).catch((h) => log(`uyarı gönderilemedi: ${h}`));
    return ozet;
  } catch (e) {
    const mesaj = (e as Error).message;
    log(`${k.etiket} taraması DÜŞTÜ: ${mesaj}`);
    await kapat({ hata: mesaj });
    // Kaynak kırılması sessiz kalmasın: arka arkaya düşüyorsa uyarı e-postası
    await kirilmaUyarisi(db, k.ad, mesaj).catch((h) => log(`uyarı gönderilemedi: ${h}`));
    const ozet = bosOzet();
    ozet.hatalar.push(`${k.etiket}: ${mesaj}`);
    return ozet;
  }
}

export async function tekKosu(): Promise<void> {
  const db = createServerSupabaseClient();
  // Each run gets its own share of fresh extractions for re-scores (worker/degerlendir.ts)
  cikarimSayaciniSifirla();
  const { profil, filtre, bildirimEposta } = await profiliOku(db);

  // No source searches by term any more (public sites are read whole), so an empty
  // term list no longer stops the run; an empty profile does.
  if (profilBosMu(profil)) {
    log("profil yok — arayüzden profil oluşturulmalı. Koşu atlandı.");
    return;
  }
  log(`profil hazır, şehir: ${filtre.sehirler.join(", ") || "(hepsi)"}`);

  let toplam = await yarimKalanlariTamamla(db, profil, filtre, log);

  const secilen = process.env.KAYNAKLAR?.split(",").map((s) => s.trim()).filter(Boolean);
  for (const k of KAYNAKLAR) {
    if (secilen?.length && !secilen.includes(k.ad)) continue;
    toplam = ozetBirlestir(toplam, await kaynagiKos(db, k, profil, filtre));
  }

  // --- Bildirim ------------------------------------------------------------
  if (bildirimEposta) {
    const gonderilen = await bildirimleriGonder(db, bildirimEposta, log).catch((h) => {
      log(`bildirim hatası: ${(h as Error).message}`);
      return 0;
    });
    if (gonderilen) log(`${gonderilen} bildirim gönderildi`);
  } else {
    log("bildirim e-postası ayarlı değil — bildirim gönderilmiyor");
  }

  log(
    `bitti: ${toplam.yeni} yeni, ${toplam.filtreElenen} filtrede elendi, ` +
      (toplam.kapiElenen ? `${toplam.kapiElenen} ön elemede elendi, ` : "") +
      `${toplam.degerlendirilen} puanlandı (${toplam.bildir} güçlü, ${toplam.ozet} özet)` +
      (toplam.tavanBekleyen ? `, ${toplam.tavanBekleyen} tavanda bekliyor` : "") +
      (toplam.cikarimBekleyen ? `, ${toplam.cikarimBekleyen} yeniden puanlama sonraki koşuya kaldı` : "") +
      `, ` +
      `$${toplam.maliyetUsd.toFixed(4)}` +
      (toplam.hatalar.length ? `, ${toplam.hatalar.length} hata` : "")
  );
  for (const h of toplam.hatalar.slice(0, 5)) log(`  ! ${h}`);
  await tavanUyarisi().catch((h) => log(`tavan uyarısı gönderilemedi: ${(h as Error).message}`));
}

async function main() {
  const dongu = process.argv.includes("--dongu");
  const aralikDk = Number(process.env.TARAMA_ARALIGI_DK) || 60;

  if (!dongu) {
    await tekKosu();
    return;
  }

  log(`döngü modu: her ${aralikDk} dakikada bir`);
  for (;;) {
    try {
      await tekKosu();
    } catch (e) {
      // Döngü hiçbir hatada durmamalı; hata loglanır, sonraki tur bekler.
      log(`koşu düştü: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, aralikDk * 60_000));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

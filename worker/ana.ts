// Ablam Kariyer — tarayıcı. VPS'te çalışır, arayüzle yalnızca veritabanı üzerinden konuşur.
//
//   npm run kariyer:tara            tek koşu, çıkar
//   npm run kariyer:tara -- --dongu  sürekli (TARAMA_ARALIGI_DK, varsayılan 60)
//
// Her koşu:
//   1. profil ve filtreleri oku
//   2. kaynakları sırayla tara (aşağıdaki KAYNAKLAR listesi)
//   3. yeni ilanları kaydet, filtrele, puanla
//   4. bildirimleri gönder
//   5. önceki koşudan yarım kalanları ve yeniden puanlama kuyruğunu tamamla (kalan
//      süreyle ve günlük tavanın yeni ilan payına dokunmadan), güçlü çıkan varsa yine bildir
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
import { BOS_PROFIL, onlisansProfiliMi, profilBosMu, profilDogrula, sehirleriDogrula, TARAMA_UYARISI, taramaDustuMu, type FiltreProfili, type HamIlan, type KariyerProfili, type Kaynak } from "../lib/kariyer";
import { iskurTara } from "./kaynaklar/iskur";
import { ilangovTara } from "./kaynaklar/ilangov";
import { kariyerKapisiTara } from "./kaynaklar/kariyerkapisi";
import { KAMU_ILAN_ANA_SAYFA, kamuIlanTara } from "./kaynaklar/kamuilan";
import { yerelYonetimTara } from "./kaynaklar/yerelyonetim";
import { adaletTara } from "./kaynaklar/adalet";
import { osymTara } from "./kaynaklar/osym";
import { pomemTara } from "./kaynaklar/pomem";
import { iskurKamuTara, iskurKurumDisiTara } from "./kaynaklar/iskurkamu";
import { okumaHarcamasiniAl } from "./kaynaklar/belge";
import { bosOzet, cikarimSayaciniSifirla, ilanlariDegerlendir, tumSatirlar, yarimKalanlariTamamla, type DegerlendirmeOzeti } from "./degerlendir";
import { bildirimleriGonder, gelistiriciyeUyar, kirilmaUyarisi, sessizSifirUyarisi } from "./bildir";
import { kpssDuyurulariniIsle, kpssSonuclariniIsle } from "./kpss/yukle";
import { hizliBekleyenSayisi, hizliHaklariGeriVer, metniEksikMi, servisArizaliMi, servisBekleyen, tekrarOkunacaklar, tekrarOkunanlariYaz } from "./yenidenoku";
import { belgeAdresleriniYaz, eskiBelgeleriSil, type BelgeAdresi } from "./kaynaklar/belgedepo";
import { bagliDuyurulariOku, kayitlilariOku, sonGunleriUzat, takipleriUygula, type SonGun } from "./takip";
import type { KayitliIlan, TakipBaglantisi } from "./kaynaklar/takip";

/**
 * Lines of this run that say a safety ceiling left ad content out ("GUVENLIK_TAVANI": 1M
 * characters of ad text, 40 files / 20 scans / 30 min per ad, 100 MiB per file). No real ad
 * should reach one, so each run's lines are mailed to the developer (tavanUyarisi).
 */
const tavanSatirlari = new Set<string>();
const tavanSatiriMi = (m: unknown) => typeof m === "string" && m.includes("GUVENLIK_TAVANI");
/**
 * Lines that say the model route itself failed: no credit, a rejected key, a paused route
 * (lib/ai-anthropic.ts yolHatasi, lib/ai.ts). From 14.12.2026 22:26 the plan credit was
 * empty for a day: scans stayed unread, extractions failed, and nothing reached the
 * developer or the scan records. Now each run's lines are mailed (servisUyarisi) and the
 * source's scan record says how many reads the route cost it (kaynagiKos).
 */
const servisSatirlari = new Set<string>();
const SERVIS_SATIRI = /credit balance|billing_error|requires more credits|insufficient credits|anahtarı reddedildi|yolu duraklatıldı|\b(?:Anthropic|OpenRouter) (?:401|402|403)\b/i;
const servisSatiriMi = (m: unknown): m is string => typeof m === "string" && SERVIS_SATIRI.test(m);
/** Reads and extractions the route cost so far (not the notices that a fallback took over) */
let servisKaybi = 0;
const servisSatiriniTut = (m: string) => {
  if (servisSatirlari.size < 200) servisSatirlari.add(m.slice(0, 400));
  if (!m.includes("OpenRouter'a dönülüyor")) servisKaybi++;
};
const log = (m: string) => {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  if (tavanSatiriMi(m)) tavanSatirlari.add(m);
  if (servisSatiriMi(m)) servisSatiriniTut(m);
};
// guvenlikTavaninaKes and aciklamaKur log through console.warn when no log is passed;
// the model routes report a switch to the fallback there too
const ilkUyari = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (tavanSatiriMi(args[0])) tavanSatirlari.add(args[0] as string);
  if (servisSatiriMi(args[0])) servisSatiriniTut(args[0]);
  ilkUyari(...args);
};

/** Hours between two mails: a route that is down, and one that only fell back to OpenRouter */
const SERVIS_UYARI_SAAT = 24;
const YEDEK_UYARI_SAAT = 24 * 7;
let sonServisUyarisi = 0;
let sonYedekUyarisi = 0;

async function servisUyarisi() {
  if (!servisSatirlari.size) return;
  const satirlar = [...servisSatirlari];
  servisSatirlari.clear();
  // Every line is the notice that OpenRouter took over: work goes on, on OpenRouter's balance
  const yedekte = satirlar.every((s) => s.includes("OpenRouter'a dönülüyor"));
  const simdi = Date.now();
  if (simdi - (yedekte ? Math.max(sonYedekUyarisi, sonServisUyarisi) : sonServisUyarisi) < (yedekte ? YEDEK_UYARI_SAAT : SERVIS_UYARI_SAAT) * 3_600_000) return;
  const konu = yedekte ? "Ablam Kariyer: Anthropic kredisi bitti, OpenRouter yedeği kullanılıyor" : "Ablam Kariyer: ilan okuma servisi çalışmıyor (kredi ya da anahtar)";
  const metin =
    (yedekte
      ? `Anthropic API bu koşuda istekleri reddetti (kredi ya da anahtar). Taranmış PDF okuma ve çıkarım OpenRouter üzerinden sürüyor; harcama OpenRouter bakiyesinden gidiyor.`
      : `Bu koşuda model servisi ${satirlar.length} kez kredi ya da anahtar hatası verdi. Taranmış PDF'ler okunamıyor, çıkarım yapılamıyor olabilir; ` +
        `okunamayan dosyalar servis düzelince birkaç saat içinde yeniden denenecek. Anthropic kredisini ve OpenRouter bakiyesini kontrol et.`) +
    `\n\n${satirlar.slice(0, 20).join("\n")}` +
    (satirlar.length > 20 ? `\n… ve ${satirlar.length - 20} satır daha` : "");
  if (!(await gelistiriciyeUyar(konu, metin))) {
    console.log("[kariyer] UYARI_EPOSTA tanımlı değil; okuma servisi uyarısı gönderilmedi");
    return;
  }
  if (yedekte) sonYedekUyarisi = simdi;
  else sonServisUyarisi = simdi;
}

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
  /** Stored open ads, for linking later correction/cancellation notices (worker/takip.ts) */
  kayitlilar: KayitliIlan[];
  /** Notices already linked to any of the source's ads (worker/takip.ts bagliDuyurulariOku) */
  bagliDuyurular: ReadonlySet<string>;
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
  /** İŞKUR: the firewall refused a page or file request; the next scan is not brought forward for waiting files */
  reddedildi?: boolean;
  /** İŞKUR: open rows the scan really read (gorulen can be the map's total with no row read) */
  satir?: number;
  /** ÖSYM only: KPSS results announcements, read into Tercih Rehberi (kpssSonuclariniIsle) */
  sonucDuyurulari?: { donem: string; url: string }[];
  /** Deadlines the list rows give for known ads; a later one extends the stored date */
  sonGunler?: SonGun[];
  /** Later notices (correction, extension, cancellation) linked to stored ads */
  takipler?: TakipBaglantisi[];
  /** Stored ads whose url now points at the copy of their PDF (worker/kaynaklar/belgedepo.ts) */
  belgeler?: BelgeAdresi[];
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
    tara: (b) => ilangovTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, kayitlilar: b.kayitlilar, bagliDuyurular: b.bagliDuyurular, log: b.log }),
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
    tara: (b) => kamuIlanTara({ bilinenKimlikler: b.bilinenKimlikler, kayitlilar: b.kayitlilar, bagliDuyurular: b.bagliDuyurular, log: b.log }),
  },
  {
    ad: "yerelyonetim",
    etiket: "Yerel Yönetimler",
    // List pages + detail + attachment per announcement in the profile's cities
    enAzAralikDk: Number(process.env.YERELYONETIM_ARALIK_DK) || 180,
    tara: (b) => yerelYonetimTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, kayitlilar: b.kayitlilar, bagliDuyurular: b.bagliDuyurular, log: b.log }),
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
    ad: "pomem",
    etiket: "Polis Akademisi (POMEM)",
    // Watches pa.edu.tr for the yearly POMEM intake (önlisans places, KPSS P93), which no
    // other scanned source carries: one JSON list request per run
    enAzAralikDk: Number(process.env.POMEM_ARALIK_DK) || 360,
    tara: (b) => pomemTara({ bilinenKimlikler: b.bilinenKimlikler, log: b.log }),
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
  {
    ad: "iskurkurumdisi",
    etiket: "İŞKUR Kurum Dışı Kamu İşçi",
    // The section's "Kurum Dışı Kamu İşçi Alım İlanları" page: municipal companies,
    // foundations and the like that take applications themselves (owner decision
    // 13.12.2026: included). Same reader as İŞKUR Kamu; only the profile's provinces
    // are requested, plus a PDF per new announcement (15 per run).
    enAzAralikDk: Number(process.env.ISKURKURUMDISI_ARALIK_DK) || 360,
    tara: (b) => iskurKurumDisiTara({ sehirler: b.sehirler, bilinenKimlikler: b.bilinenKimlikler, tekrar: b.tekrar, log: b.log }),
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

/** Visual-read spend of the scans of the run in progress (the run's log line adds it up) */
let kosuOkumaHarcamasi = 0;
/**
 * false for the rest of a run once the database said kariyer_taramalar.okuma_maliyet is not
 * there (db/kariyer-okuma-maliyeti.sql not run yet): the spend is then logged only
 */
let okumaSutunuVar = true;
let okumaSutunuDuyuruldu = false;
/**
 * Read spend that is on no row yet: the scan's row could not be created or the write
 * failed. Kept across scans and runs and added to the next row that takes a write (for the
 * day's total it does not matter which scan's row holds it).
 */
let yazilamayanOkuma = 0;

/**
 * Takes the visual-read spend collected since the last call (worker/kaynaklar/belge.ts) and
 * puts it on the scan's row, where worker/degerlendir.ts bugunkuHarcama counts it toward
 * the day's cap. Called as soon as the source returned, so the scoring of that same scan's
 * ads already sees it, and again when the row is closed; `satir.yazilan` is what the row
 * holds so far. A write of its own: a missing column must not keep the scan from being
 * recorded. Best effort.
 */
async function okumaHarcamasiniKaydet(db: Db, taramaId: string | undefined, satir: { yazilan: number }): Promise<void> {
  const yeni = okumaHarcamasiniAl();
  kosuOkumaHarcamasi += yeni;
  // Without the column nothing is carried over: it would all land on the day the SQL is run
  if (!okumaSutunuVar) return;
  yazilamayanOkuma += yeni;
  if (!taramaId || !(yazilamayanOkuma > 0)) return;
  const tutar = Number((satir.yazilan + yazilamayanOkuma).toFixed(6));
  const { error } = await db.from("kariyer_taramalar").update({ okuma_maliyet: tutar }).eq("id", taramaId);
  if (!error) {
    satir.yazilan = tutar;
    yazilamayanOkuma = 0;
    return;
  }
  // PGRST204: the API does not know the column (measured 15.12.2026, before the SQL was run)
  if (error.code !== "PGRST204" && !/okuma_maliyet/.test(error.message)) {
    log(`dosya okuma maliyeti yazılamadı, sonraki taramada yeniden denenecek: ${error.message}`);
    return;
  }
  okumaSutunuVar = false;
  yazilamayanOkuma = 0;
  if (!okumaSutunuDuyuruldu) {
    okumaSutunuDuyuruldu = true;
    log("dosya okuma maliyeti günlük tavana sayılamıyor: kariyer_taramalar.okuma_maliyet sütunu yok (db/kariyer-okuma-maliyeti.sql)");
  }
}

/** Partial-failure scans are tried again after this many minutes at most */
const UYARI_ARALIGI_DK = 120;
/**
 * An İŞKUR scan that left an ad's own file undownloaded (a dropped connection) is tried
 * again on the next hourly run: 50, not 60, so a run starting a little early still counts.
 * Bounded per ad by worker/yenidenoku.ts EN_COK_INDIRME_DENEMESI. Not after a firewall
 * refusal (a page or a file), and not when the scan read no rows at all (the next one
 * would not reach the files either).
 */
const HIZLI_ARALIGI_DK = 50;
/** Marks that scan's warning; yakinZamandaTarandiMi reads it back from the record */
const HIZLI_NOTU = "ilanın dosyası indirilemedi ya da okunmayı bekliyor, bir sonraki koşuda yeniden denenecek";

/**
 * Kaynağın son başarılı taraması şu kadar dakikadan yeniyse atla. A scan that finished with
 * a partial-failure warning counts as done (it used to make the 6-hour browser sources run
 * every hour while one province kept failing); it is tried again after UYARI_ARALIGI_DK.
 */
async function yakinZamandaTarandiMi(db: Db, kaynak: Kaynak, dk: number): Promise<boolean> {
  const { data } = await db
    .from("kariyer_taramalar")
    .select("bitis, hata")
    .eq("kaynak", kaynak)
    .not("bitis", "is", null)
    .order("bitis", { ascending: false })
    .limit(20);
  const son = ((data ?? []) as { bitis: string | null; hata: string | null }[]).find((r) => !taramaDustuMu(r.hata));
  if (!son?.bitis) return false;
  const aralik = son.hata ? Math.min(dk, son.hata.includes(HIZLI_NOTU) ? HIZLI_ARALIGI_DK : UYARI_ARALIGI_DK) : dk;
  return Date.now() - new Date(son.bitis).getTime() < aralik * 60_000;
}

/**
 * Kaynakta daha önce görülen kimlikler — detayı yeniden çekilmesin. Every stored id of
 * the source, in pages (tumSatirlar). A failed read throws (the scan is then recorded as
 * failed and retried): with a partial or empty set the scan would download known ads
 * again and fill its detail limit with them.
 */
async function bilinenKimlikleriOku(db: Db, kaynak: Kaynak): Promise<Set<string>> {
  let satirlar: { kaynak_id: string }[];
  try {
    satirlar = await tumSatirlar<{ kaynak_id: string }>(() =>
      db
        .from("kariyer_ilanlar")
        .select("kaynak_id", { count: "exact" })
        .eq("kaynak", kaynak)
        .not("kaynak_id", "is", null)
        .order("id", { ascending: true })
    );
  } catch (e) {
    throw new Error(`bilinen ilanlar okunamadı: ${(e as Error).message}`);
  }
  return new Set(satirlar.map((r) => r.kaynak_id));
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
  let satirlar: { id: string; kaynak_id: string; kaldirildi: string | null; aranan: string | null }[];
  try {
    satirlar = await tumSatirlar<(typeof satirlar)[number]>(() =>
      db
        .from("kariyer_ilanlar")
        .select("id, kaynak_id, kaldirildi, aranan:ham->>aranan", { count: "exact" })
        .eq("kaynak", kaynak)
        .not("kaynak_id", "is", null)
        .order("id", { ascending: true })
    );
  } catch (e) {
    log(`kaldırılan ilan denetimi atlandı (${kaynak}): ${(e as Error).message}`);
    return;
  }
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

  // Kept outside the try: when the scan itself fails, the quick-retry tries taken for it
  // are handed back (hizliHaklariGeriVer)
  let tekrar: Awaited<ReturnType<typeof tekrarOkunacaklar>> = new Map();
  let tarandi = false;
  /** Read spend already written on this scan's row (okumaHarcamasiniKaydet) */
  const okumaSatiri = { yazilan: 0 };
  try {
    const bilinenKimlikler = await bilinenKimlikleriOku(db, k.ad);
    // Ads whose text could not be read are read again once a day (yenidenoku.ts): to the
    // source they are unknown. Best effort, the scan itself must not depend on it.
    tekrar = await tekrarOkunacaklar(db, k.ad, filtre).catch((h) => {
      log(`${k.etiket}: ${(h as Error).message}`);
      return new Map() as Awaited<ReturnType<typeof tekrarOkunacaklar>>;
    });
    for (const kimlik of tekrar.keys()) bilinenKimlikler.delete(kimlik);
    // Best effort as well: without them notices are only not linked this run (both or neither,
    // so a notice linked earlier is never linked again for want of the second list)
    const [kayitlilar, bagliDuyurular] = await Promise.all([kayitlilariOku(db, k.ad), bagliDuyurulariOku(db, k.ad)]).catch(
      (h): [KayitliIlan[], Set<string>] => {
        log(`${k.etiket}: ${(h as Error).message}`);
        return [[], new Set()];
      }
    );
    const kayipOnce = servisKaybi;
    const sonuc = await k.tara({ sehirler: filtre.sehirler, bilinenKimlikler, tekrar: new Set(tekrar.keys()), kayitlilar, bagliDuyurular, log });
    tarandi = true;
    // Before this scan's own ads are scored: the day's spend they are measured against
    // (ilanlariDegerlendir below) then includes what reading their files just cost
    await okumaHarcamasiniKaydet(db, tarama?.id, okumaSatiri).catch((h) => log(`${k.etiket}: ${(h as Error).message}`));
    const okumaKaybi = servisKaybi - kayipOnce;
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
    // Extended deadlines and linked notices: single-row updates, a failure is logged only
    if (sonuc.sonGunler?.length) {
      await sonGunleriUzat(db, k.ad, sonuc.sonGunler, log).catch((h) => log(`${k.etiket}: son başvuru uzatımları yazılamadı: ${(h as Error).message}`));
    }
    if (sonuc.takipler?.length) {
      await takipleriUygula(db, k.ad, sonuc.takipler, log).catch((h) => log(`${k.etiket}: duyurular bağlanamadı: ${(h as Error).message}`));
    }
    if (sonuc.belgeler?.length) {
      await belgeAdresleriniYaz(db, k.ad, sonuc.belgeler, log).catch((h) => log(`${k.etiket}: PDF bağlantıları yazılamadı: ${(h as Error).message}`));
    }
    // Copies of long-expired ads' PDFs leave the bucket
    if (k.ad === "kamuilan") {
      await eskiBelgeleriSil(db, k.ad, KAMU_ILAN_ANA_SAYFA, log).catch((h) => log(`${k.etiket}: eski PDF kopyaları silinemedi: ${(h as Error).message}`));
    }

    const ozet = await ilanlariDegerlendir(db, yeniIlanlar, profil, filtre, log);
    // The scan finished: a partial failure is kept as a warning, not as a failed scan
    // Reads the model route cost this scan (no credit, rejected key): on the record, so the
    // status panel is not green and the scan is tried again within UYARI_ARALIGI_DK
    const servisNotu = okumaKaybi ? `okuma servisi ${okumaKaybi} kez hata verdi (kredi ya da anahtar); dosyalar okunamadı` : undefined;
    // Files still waiting for the route (probe places, the run's limit): the warning keeps
    // the next scan within UYARI_ARALIGI_DK, so a route that came back clears them in hours
    // Counted with them: ads picked for this run that the source did not reach (its file
    // limit, a refused download) or whose text is still missing
    const okunanlar = new Map(sonuc.ilanlar.flatMap((i) => (i.kaynakId ? [[i.kaynakId, i] as const] : [])));
    const denenmeyen = [...tekrar].filter(([kimlik, r]) => {
      const i = okunanlar.get(kimlik);
      return servisArizaliMi(r.ham) && (!i || metniEksikMi(i.kaynak, i.aciklama, i.ham));
    }).length;
    const bekleyen = servisBekleyen(k.ad) + denenmeyen;
    const bekleyenNotu = bekleyen ? `${bekleyen} dosya okuma servisini bekliyor, yeniden denenecek` : undefined;
    // Ads whose own file was not downloaded (the connection dropped) or waits to be read as
    // an image: the note brings the next scan within HIZLI_ARALIGI_DK
    const hizli = (sonuc.satir ?? sonuc.gorulen) && !sonuc.reddedildi ? hizliBekleyenSayisi(k.ad, tekrar, sonuc.ilanlar, filtre) : 0;
    // The firewall cut the scan short: the files picked for a quick retry that it never got
    // to keep their try (no hurried scan follows, so this does not knock any more often)
    if (sonuc.reddedildi) {
      const ulasilmayan = new Map([...tekrar].filter(([kimlik]) => !okunanlar.has(kimlik)));
      await hizliHaklariGeriVer(db, ulasilmayan, log).catch((h) => log(`${k.etiket}: ${(h as Error).message}`));
    }
    const hizliNotu = hizli ? `${hizli} ${HIZLI_NOTU}` : undefined;
    const uyari = [sonuc.uyari, servisNotu, bekleyenNotu, hizliNotu, ...ozet.hatalar.slice(0, 5)].filter(Boolean).join(" | ");
    await kapat({
      bulunan: sonuc.gorulen,
      yeni: ozet.yeni,
      hata: uyari ? `${TARAMA_UYARISI}${uyari}` : null,
    });
    await okumaHarcamasiniKaydet(db, tarama?.id, okumaSatiri).catch((h) => log(`${k.etiket}: ${(h as Error).message}`));
    if (!sonuc.gorulen) await sessizSifirUyarisi(db, k.ad, k.etiket).catch((h) => log(`uyarı gönderilemedi: ${h}`));
    return ozet;
  } catch (e) {
    const mesaj = (e as Error).message;
    log(`${k.etiket} taraması DÜŞTÜ: ${mesaj}`);
    await kapat({ hata: mesaj });
    // A scan that failed half-way may have paid for reads before it did
    await okumaHarcamasiniKaydet(db, tarama?.id, okumaSatiri).catch((h) => log(`${k.etiket}: ${(h as Error).message}`));
    if (!tarandi) await hizliHaklariGeriVer(db, tekrar, log).catch((h) => log(`${k.etiket}: ${(h as Error).message}`));
    // Kaynak kırılması sessiz kalmasın: arka arkaya düşüyorsa uyarı e-postası
    await kirilmaUyarisi(db, k.ad, mesaj).catch((h) => log(`uyarı gönderilemedi: ${h}`));
    const ozet = bosOzet();
    ozet.hatalar.push(`${k.etiket}: ${mesaj}`);
    return ozet;
  }
}

/** Minutes between runs in loop mode */
const TARAMA_ARALIGI_DK = Number(process.env.TARAMA_ARALIGI_DK) || 60;
/**
 * Minutes of the interval kept free of re-scores (YENIDEN_PAYI_DK env): the re-score queue
 * starts no new ad once the run is this close to a full interval. The ad already started
 * still finishes (one extraction takes 1-4 min, its timeout is 30).
 */
const YENIDEN_PAYI_DK = Number(process.env.YENIDEN_PAYI_DK) || 15;

export async function tekKosu(): Promise<void> {
  const kosuBasi = Date.now();
  const db = createServerSupabaseClient();
  // Each run gets its own share of fresh extractions for re-scores (worker/degerlendir.ts)
  cikarimSayaciniSifirla();
  // The run's visual-read spend is counted from here (worker/kaynaklar/belge.ts); the
  // column is tried again each run, so the day's cap starts counting it once the SQL is run
  okumaHarcamasiniAl();
  kosuOkumaHarcamasi = 0;
  okumaSutunuVar = true;
  const { profil, filtre, bildirimEposta } = await profiliOku(db);

  // No source searches by term any more (public sites are read whole), so an empty
  // term list no longer stops the run; an empty profile does.
  if (profilBosMu(profil)) {
    log("profil yok — arayüzden profil oluşturulmalı. Koşu atlandı.");
    return;
  }
  log(`profil hazır, şehir: ${filtre.sehirler.join(", ") || "(hepsi)"}`);

  // New ads first: scanned, scored and mailed before the re-score queue, which used to run
  // first and held new ads and their mail back 0.5-2 h on mass re-score days (audit 13.12.2026)
  let toplam = bosOzet();
  const secilen = process.env.KAYNAKLAR?.split(",").map((s) => s.trim()).filter(Boolean);
  for (const k of KAYNAKLAR) {
    if (secilen?.length && !secilen.includes(k.ad)) continue;
    toplam = ozetBirlestir(toplam, await kaynagiKos(db, k, profil, filtre));
  }

  // --- Bildirim ------------------------------------------------------------
  const bildir = async () => {
    if (!bildirimEposta) return;
    const gonderilen = await bildirimleriGonder(db, bildirimEposta, log).catch((h) => {
      log(`bildirim hatası: ${(h as Error).message}`);
      return 0;
    });
    if (gonderilen) log(`${gonderilen} bildirim gönderildi`);
  };
  if (bildirimEposta) await bildir();
  else log("bildirim e-postası ayarlı değil — bildirim gönderilmiyor");

  // --- Yarım kalanlar ve yeniden puanlama --------------------------------------
  // After the mail, within what is left of the interval (re-scores only; unscored ads
  // left over from earlier runs go first and are not cut short)
  const bitis = kosuBasi + Math.max(5, TARAMA_ARALIGI_DK - YENIDEN_PAYI_DK) * 60_000;
  // Ads stored in this run's scan wait for the next run (a failed score is not retried at once)
  const yarim = await yarimKalanlariTamamla(db, profil, filtre, log, bitis, kosuBasi);
  toplam = ozetBirlestir(toplam, yarim);
  // A re-score lifted to a strong match (or a left-over ad scored strong) goes out this run
  if (yarim.bildir) await bildir();

  // Each scan's reads, plus any made outside a scan (none today; not on a scan's row then)
  const okuma = kosuOkumaHarcamasi + okumaHarcamasiniAl();
  log(
    `bitti: ${toplam.yeni} yeni, ${toplam.filtreElenen} filtrede elendi, ` +
      (toplam.kapiElenen ? `${toplam.kapiElenen} ön elemede elendi, ` : "") +
      `${toplam.degerlendirilen} puanlandı (${toplam.bildir} güçlü, ${toplam.ozet} özet)` +
      (toplam.tavanBekleyen ? `, ${toplam.tavanBekleyen} tavanda bekliyor` : "") +
      (toplam.cikarimBekleyen ? `, ${toplam.cikarimBekleyen} yeniden puanlama sonraki koşuya kaldı` : "") +
      `, ` +
      // Scoring plus what reading scanned PDFs and image files cost; the second used to be
      // in no total (only in each file's own log line)
      `$${(toplam.maliyetUsd + okuma).toFixed(4)}` +
      (okuma ? ` (puanlama $${toplam.maliyetUsd.toFixed(4)} + dosya okuma $${okuma.toFixed(4)})` : "") +
      (toplam.hatalar.length ? `, ${toplam.hatalar.length} hata` : "")
  );
  for (const h of toplam.hatalar.slice(0, 5)) log(`  ! ${h}`);
  await tavanUyarisi().catch((h) => log(`tavan uyarısı gönderilemedi: ${(h as Error).message}`));
  await servisUyarisi().catch((h) => log(`okuma servisi uyarısı gönderilemedi: ${(h as Error).message}`));
}

async function main() {
  const dongu = process.argv.includes("--dongu");
  const aralikDk = TARAMA_ARALIGI_DK;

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

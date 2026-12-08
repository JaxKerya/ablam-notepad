// Ablam Kariyer — paylaşılan tipler, sabitler ve saf yardımcılar.
// Hem arayüz (app/kariyer) hem tarayıcı (worker/) buradan okur.

// --- Tipler -----------------------------------------------------------------

/**
 * Modelin ablamın serbest metninden çıkardığı profil. Ablam düzenleyebilir;
 * eşleştirme BUNU okur, serbest metni değil. Bütün alanlar düz Türkçe, kısa
 * maddeler — ekranda "seni şöyle anladım" diye gösterilecek.
 */
export interface KariyerProfili {
  /** 1-2 cümle: kim, ne arıyor */
  ozet: string;
  /** Doğrudan yapabildiği işler ve pozisyonlar */
  yapabildigi: string[];
  /** Kendi alanı değil ama kabul edeceği işler — "ilgini çekebilir" buradan çıkıyor */
  kabulEder: string[];
  /** Açıkça istemedikleri — sert dışlama değil, modele güçlü olumsuz sinyal */
  istemez: string[];
  /** Öne çıkan beceri, deneyim, belge */
  guclu: string[];
  /** Kaynaklarda arama yapmak için kısa terimler (İŞKUR arama kutusuna gidecek) */
  aramaTerimleri: string[];
}

/**
 * Bölüm ablama açık mı? Vercel'de NEXT_PUBLIC_KARIYER_ACIK=false iken ana
 * sayfada "yakında" olarak durur, /kariyer "yakında" ekranı gösterir. Tarayıcı
 * (worker) bundan bağımsız çalışmaya devam eder — açıldığı gün liste dolu olsun.
 * Geliştiren kişi /kariyer?onizleme=1 ile açar (tarayıcıda kalıcı).
 */
export const KARIYER_ACIK = process.env.NEXT_PUBLIC_KARIYER_ACIK !== "false";
export const ONIZLEME_ANAHTARI = "kariyer-onizleme";

export type Kaynak = "iskur" | "ilangov" | "kariyerkapisi" | "kamuilan" | "yerelyonetim" | "iskurkamu" | "adalet" | "osym" | "linkedin" | "jooble" | "careerjet" | "isbul" | "eleman" | "kariyer" | "indeed" | "eposta";
export type Karar = "bildir" | "ozet" | "listele" | "ele";

/** Arayüzde ve e-postada görünen kaynak adı */
export const KAYNAK_ETIKETI: Record<string, string> = {
  iskur: "İŞKUR",
  ilangov: "ilan.gov.tr",
  kariyerkapisi: "Kariyer Kapısı",
  kamuilan: "Kamu İlan",
  yerelyonetim: "Yerel Yönetimler",
  iskurkamu: "İŞKUR Kamu İlanları",
  adalet: "Adalet Bakanlığı",
  osym: "ÖSYM",
  linkedin: "LinkedIn",
  jooble: "Jooble",
  careerjet: "Careerjet",
  isbul: "İş Bul",
  eleman: "Eleman.net",
};
export const kaynakEtiketi = (k: string) => KAYNAK_ETIKETI[k] ?? k;

// --- Public sector only ---------------------------------------------------------
//
// User decision, 08.12.2026: Ablam Kariyer carries only public-sector ads read from
// official (.gov.tr) sites. The private job boards below are no longer scanned
// (worker/ana.ts), and the ads they left in the database stay out of the lists, the
// e-mails and the scoring queue. İŞKUR is an official site that lists both kinds:
// only the ads found through its "Kamu" workplace filter count.

export const OZEL_SEKTOR_KAYNAKLARI: readonly string[] = ["linkedin", "jooble", "careerjet", "isbul", "eleman", "kariyer", "indeed", "eposta"];

/** First line of the description of an İŞKUR ad found through the "Kamu" filter (worker/kaynaklar/iskur.ts) */
export const ISKUR_KAMU_ISARETI = "İşyeri türü: Kamu";

export function kamuIlaniMi(ilan: { kaynak: string; aciklama?: string | null }): boolean {
  if (OZEL_SEKTOR_KAYNAKLARI.includes(ilan.kaynak)) return false;
  return ilan.kaynak !== "iskur" || (ilan.aciklama ?? "").startsWith(ISKUR_KAMU_ISARETI);
}

/**
 * The same rule as two PostgREST filters on kariyer_ilanlar, for queries that cannot
 * load every description to call kamuIlaniMi. Apply both:
 *   .not("kaynak", "in", OZEL_KAYNAK_LISTESI).or(ISKUR_KAMU_KOSULU)
 * On an embedded kariyer_ilanlar!inner(...), prefix the column with the table name and
 * pass { referencedTable: "kariyer_ilanlar" } to .or().
 */
export const OZEL_KAYNAK_LISTESI = `(${OZEL_SEKTOR_KAYNAKLARI.join(",")})`;
export const ISKUR_KAMU_KOSULU = `kaynak.neq.iskur,aciklama.like."${ISKUR_KAMU_ISARETI}*"`;

export type GeriBildirim = "ilgilendim" | "ilgilenmedim";

export interface KariyerIlani {
  id: string;
  kaynak: Kaynak;
  kaynak_id: string | null;
  parmak_izi: string;
  baslik: string;
  sirket: string | null;
  sehir: string | null;
  aciklama: string | null;
  url: string | null;
  yayin_tarihi: string | null;
  son_basvuru: string | null;
  gorulme: string;
}

export interface KariyerEslesmesi {
  ilan_id: string;
  puan: number;
  gerekce: string | null;
  uyusan: string[];
  uyusmayan: string[];
  karar: Karar;
  bildirildi: string | null;
  geri_bildirim: GeriBildirim | null;
  geri_bildirim_notu: string | null;
  degerlendirildi: string;
}

/** Kaynaktan gelen, henüz kaydedilmemiş ilan */
export interface HamIlan {
  kaynak: Kaynak;
  kaynakId?: string;
  baslik: string;
  sirket?: string;
  sehir?: string;
  aciklama?: string;
  url?: string;
  yayinTarihi?: string;
  sonBasvuru?: string;
  /** Kaynağın verdiği maaş metni (Jooble/Careerjet); modele gider, kolon değil */
  maas?: string;
  ham?: unknown;
}

// --- Eşikler ----------------------------------------------------------------

/**
 * Puan -> karar. Bildirim yorgunluğuna karşı asıl savunma bu üç sayı:
 * günde 20 orta halli eşleşme gönderilirse bir haftada susturulur.
 *   bildir  — anında e-posta
 *   ozet    — akşam tek özet mesajında
 *   listele — yalnızca arayüzde
 *   ele     — kaydedilir ama gösterilmez (ölçüm ve geri dönüş için)
 * Değerler ilk haftalarda ablamın geri bildirimiyle ayarlanacak.
 */
export const ESIK = { bildir: 75, ozet: 50, listele: 25 } as const;

export function kararVer(puan: number): Karar {
  if (puan >= ESIK.bildir) return "bildir";
  if (puan >= ESIK.ozet) return "ozet";
  if (puan >= ESIK.listele) return "listele";
  return "ele";
}

export const KARAR_ETIKETI: Record<Karar, string> = {
  bildir: "Güçlü eşleşme",
  ozet: "Bakmaya değer",
  listele: "Zayıf",
  ele: "Uyumsuz",
};

// --- İlan güvenilirliği --------------------------------------------------------

/**
 * Kırmızı bayrak, puanın içine gizlenmez; ayrı tutulur ve puana TAVAN koyar
 * (career-ops'un "risk caps" fikri): kritik ≤ 40 (asla bildirilmez), orta ≤ 74.
 *
 * KAPALI (kullanıcı kararı, 20.09.2026): prompt bölümü gönderilmez, model risk
 * döndürse de kaydedilmez ve tavan uygulanmaz; arayüz/e-posta boş risk gördüğü
 * için hiçbir şey göstermez. Açmak için true yap — kolonlar ve kod yerinde.
 */
export const ILAN_GUVENILIRLIGI = false;
export type Risk = "kritik" | "orta";
export const RISK_TAVANI: Record<Risk, number> = { kritik: 40, orta: 74 };
export const riskDogrula = (v: unknown): Risk | null => (v === "kritik" || v === "orta" ? v : null);
export const riskliPuan = (puan: number, risk: Risk | null) => (risk ? Math.min(puan, RISK_TAVANI[risk]) : puan);

// --- Başvuru takibi ----------------------------------------------------------

/** basvurdu → gorusme → olumsuz | kabul. Ablam işaretler, sistem hatırlatır. */
export type BasvuruDurumu = "basvurdu" | "gorusme" | "olumsuz" | "kabul";
export const BASVURU_DURUMLARI: BasvuruDurumu[] = ["basvurdu", "gorusme", "olumsuz", "kabul"];
export const BASVURU_ETIKETI: Record<BasvuruDurumu, string> = {
  basvurdu: "Başvurdum",
  gorusme: "Görüşmedeyim",
  olumsuz: "Olumsuz",
  kabul: "Kabul",
};
export const basvuruDogrula = (v: unknown): BasvuruDurumu | null =>
  BASVURU_DURUMLARI.includes(v as BasvuruDurumu) ? (v as BasvuruDurumu) : null;

/**
 * Hatırlatma takvimi (career-ops cadence'inden): başvurudan 10 gün sonra ilk,
 * sonra 7 günde bir; yalnız cevap beklenen durumlarda (basvurdu). Görüşme
 * sonrası hatırlatma yok — orası ablamın kendi takibi.
 */
export const TAKIP_ILK_GUN = 10;
export const TAKIP_ARALIK_GUN = 7;
export function takipGerekli(durum: BasvuruDurumu | null, basvuruTs: string | null, sonHatirlatma: string | null, simdi = new Date()): number | null {
  if (durum !== "basvurdu" || !basvuruTs) return null;
  const gun = Math.floor((simdi.getTime() - new Date(basvuruTs).getTime()) / 86_400_000);
  if (gun < TAKIP_ILK_GUN) return null;
  if (sonHatirlatma && (simdi.getTime() - new Date(sonHatirlatma).getTime()) / 86_400_000 < TAKIP_ARALIK_GUN) return null;
  return gun;
}

// --- Metin yardımcıları -------------------------------------------------------

const TR_HARF: Record<string, string> = {
  ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u",
  Ç: "c", Ğ: "g", İ: "i", Ö: "o", Ş: "s", Ü: "u",
};

/** Türkçe harfleri katlar, küçültür, harf-rakam dışını tek boşluğa indirir */
export function sadelestir(metin: string): string {
  return metin
    .replace(/[çğıöşüÇĞİÖŞÜ]/g, (h) => TR_HARF[h] ?? h)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Tekilleştirme anahtarı: aynı ilan bir sonraki taramada ikinci kez
 * değerlendirilmesin.
 *
 * Kaynak kimlik veriyorsa kaynak#kimlik — kaynağın kendi "aynı ilan" tanımı.
 * İlk sürüm şirketli ilanda başlık+şirket+şehir kullanıyordu; aynı şirket aynı
 * unvanla YENİ ilan açınca eskiyle çakışıp kayboluyordu (denetim bulgusu).
 * Aynı ilanın iki kaynaktan iki kayıt olması kabul edilen bedel — kaynaklar
 * arası benzerlik tekilleştirmesi denenip kaldırılmıştı (worker/degerlendir.ts).
 * Kimlik yoksa başlık+şirket+şehir.
 */
export function parmakIzi(ilan: Pick<HamIlan, "kaynak" | "kaynakId" | "baslik" | "sirket" | "sehir">): string {
  if (ilan.kaynakId) return `${ilan.kaynak}#${ilan.kaynakId}`;
  return [ilan.kaynak, sadelestir(ilan.baslik), sadelestir(ilan.sirket ?? ""), sadelestir(sehirAdi(ilan.sehir ?? ""))].join("|");
}

/** "İSTANBUL / FATİH" -> "İSTANBUL", "Ankara (Çankaya)" -> "Ankara". Parmak izi için; filtre için değil. */
export function sehirAdi(ham: string): string {
  return ham.split(/[\/(,\-–]/)[0].trim();
}

/** 81 il, sadeleştirilmiş. Filtre yalnızca bu adlardan birini görünce karar veriyor. */
const ILLER = new Set(
  [
    "adana", "adiyaman", "afyonkarahisar", "afyon", "agri", "amasya", "ankara", "antalya", "artvin", "aydin",
    "balikesir", "bilecik", "bingol", "bitlis", "bolu", "burdur", "bursa", "canakkale", "cankiri", "corum",
    "denizli", "diyarbakir", "edirne", "elazig", "erzincan", "erzurum", "eskisehir", "gaziantep", "giresun",
    "gumushane", "hakkari", "hatay", "isparta", "mersin", "icel", "istanbul", "izmir", "kars", "kastamonu",
    "kayseri", "kirklareli", "kirsehir", "kocaeli", "konya", "kutahya", "malatya", "manisa", "kahramanmaras",
    "maras", "mardin", "mugla", "mus", "nevsehir", "nigde", "ordu", "rize", "sakarya", "samsun", "siirt",
    "sinop", "sivas", "tekirdag", "tokat", "trabzon", "tunceli", "sanliurfa", "urfa", "usak", "van", "yozgat",
    "zonguldak", "aksaray", "bayburt", "karaman", "kirikkale", "batman", "sirnak", "bartin", "ardahan",
    "igdir", "yalova", "karabuk", "kilis", "osmaniye", "duzce",
  ]
);

/**
 * Konum metninin içindeki il adları. Kaynaklar üç biçimde veriyor:
 * "Küçükçekmece, İstanbul" (Careerjet, ilçe önce), "Sincan" (LinkedIn, yalnız
 * ilçe), "Üsküdar, Kuzguncuk" (Jooble, ilçe+semt), "ANKARA / SİNCAN" (İŞKUR).
 * Parçalara bölünür, il listesinde olanlar döner. "İstanbul Avrupa" gibi
 * çok kelimeli parçalar için kelime kelime de bakılır.
 */
export function konumdakiIller(konum: string): string[] {
  const bulunan = new Set<string>();
  for (const parca of konum.split(/[\/(),\-–|]/)) {
    const sade = sadelestir(parca);
    if (!sade) continue;
    if (ILLER.has(sade)) bulunan.add(sade);
    for (const kelime of sade.split(" ")) if (ILLER.has(kelime)) bulunan.add(kelime);
  }
  return [...bulunan];
}

// Hibrit uzaktan DEĞİL: "haftada 3 gün İstanbul ofisi" Ankara'daki kişiye uymaz.
const UZAKTAN = /\b(uzaktan|remote|home ?office|evden)\b/i;

export function uzaktanMi(ilan: Pick<HamIlan, "baslik" | "aciklama" | "sehir">): boolean {
  return UZAKTAN.test([ilan.baslik, ilan.aciklama ?? "", ilan.sehir ?? ""].join(" "));
}

// --- Sert filtre ----------------------------------------------------------------

export interface FiltreProfili {
  /** Boş = her yer. Birden fazla olabilir; ilan bunlardan birine uyarsa geçer. */
  sehirler: string[];
  uzaktan_olur: boolean;
  /** Profile says associate degree (önlisans): jobs demanding only a bachelor's are dropped (egitimEngeli) */
  onlisans?: boolean;
}

/** True when the profile text says the person holds an associate degree */
export function onlisansProfiliMi(profil: Pick<KariyerProfili, "ozet" | "guclu">): boolean {
  return /ön ?lisans|onlisans/i.test([profil.ozet, ...profil.guclu].join(" "));
}

// Associate degree, high school or their KPSS score types (P93 önlisans, P94 ortaöğretim):
// if any of these appears, at least one post may accept her, so the model reads it.
const ONLISANS_KABUL = /ön ?lisans|onlisans|p ?93\b|meslek yüksekokul|iki yıllık|2 yıllık|ortaöğretim|ortaogretim|\blise\b|lise mezun|p ?94\b|ilköğretim/;
// Bachelor's-only signals. The lookbehinds keep "önlisans mezunu" from matching "lisans mezunu".
// "lisans düzeyinde eğitim veren" and the loose KPSS…P3 form (covers "KPSSP3" and "KPSS (B) … P3")
// were added 12.11.2026: a 162-post sözleşmeli kütüphaneci ad (lisans only) slipped through.
const YALNIZ_LISANS =
  /(?<!ön ?)(?<!ön)lisans (?:düzeyinde |programından |programlarından |bölümünden |bölümlerinden )?mezun|fakülte(?:si|lerin)?[^.\n]{0,40}mezun|dört yıllık|4 yıllık|lisans düzeyinde eğitim veren|kpss[^.\n]{0,40}p ?3\b|\bp ?3 puan|kpss p ?(?:[1-4][0-9])\b/;

/**
 * Mechanical education check for an associate-degree holder: the job is dropped
 * only when its text asks for a bachelor's (or a bachelor-level KPSS score type)
 * and nowhere mentions önlisans, high school or P93/P94. Mixed announcements
 * (one post for önlisans, others for lisans) go to the model.
 * Measured 10.11.2026 on 942 scored jobs: drops 31, none of the 16 the model
 * scored 40+, highest dropped score 15 (already rejected by the model for the
 * same reason).
 */
export function egitimEngeli(ilan: Pick<HamIlan, "baslik" | "aciklama">): string | null {
  const metin = `${ilan.baslik}\n${ilan.aciklama ?? ""}`.toLocaleLowerCase("tr");
  if (!YALNIZ_LISANS.test(metin) || ONLISANS_KABUL.test(metin)) return null;
  return "ilan yalnızca lisans (dört yıllık) mezunu istiyor, önlisans geçmiyor";
}

/** Modelin "bunlar da uyabilir" dediği yakın işler — ablam tıklayıp ekler, eklemezse yok sayılır */
export interface ProfilOnerisi {
  is: string;
  neden: string;
}

/**
 * Model çağrılmadan önce uygulanan filtre. Yargı değil, mekanik eleme:
 * şehir uyuşmuyorsa ve ilan uzaktan değilse modele hiç sorulmaz — para da
 * gürültü de burada kesiliyor. Elenme sebebini döndürür, geçerse null.
 *
 * Bilerek dar: yalnızca kesin olarak bilinen şeyleri eliyor. Şehri boş ilan
 * elenmez, model bakar. Yanlış eleme yanlış bildirimden daha kötü — elenen
 * ilan bir daha görülmüyor.
 */
export function sertFiltre(ilan: HamIlan, profil: FiltreProfili): string | null {
  if (profil.onlisans) {
    const engel = egitimEngeli(ilan);
    if (engel) return engel;
  }
  if (!profil.sehirler.length || !ilan.sehir) return null;
  // İl adı yoksa ("Sincan", "Üsküdar, Kuzguncuk") elenmez — model ilçeyi bilir.
  // İlk sürüm virgülden önceki parçayı il sanıp "Küçükçekmece, İstanbul"ı eliyordu.
  const ilanin = konumdakiIller(ilan.sehir);
  if (!ilanin.length) return null;
  const istenen = profil.sehirler.map(sadelestir);
  if (ilanin.some((il) => istenen.includes(il))) return null;
  if (profil.uzaktan_olur && uzaktanMi(ilan)) return null;
  return `şehir uyuşmuyor (${ilan.sehir})`;
}

/** Şehir listesini temizler: boşları atar, "ankara" -> "Ankara", tekrarları siler */
export function sehirleriDogrula(ham: unknown): string[] {
  if (!Array.isArray(ham)) return [];
  const gorulen = new Set<string>();
  const sonuc: string[] = [];
  for (const x of ham) {
    if (typeof x !== "string") continue;
    const ad = x.trim().replace(/\s+/g, " ");
    if (!ad) continue;
    const anahtar = sadelestir(ad);
    if (gorulen.has(anahtar)) continue;
    gorulen.add(anahtar);
    sonuc.push(ad.charAt(0).toLocaleUpperCase("tr") + ad.slice(1).toLocaleLowerCase("tr"));
  }
  return sonuc.slice(0, 10);
}

// --- Boş profil ----------------------------------------------------------------

export const BOS_PROFIL: KariyerProfili = {
  ozet: "",
  yapabildigi: [],
  kabulEder: [],
  istemez: [],
  guclu: [],
  aramaTerimleri: [],
};

/** Modelden gelen profil nesnesini güvenli hâle getirir */
export function profilDogrula(ham: unknown): KariyerProfili {
  const o = (ham && typeof ham === "object" ? ham : {}) as Record<string, unknown>;
  const dizi = (v: unknown) =>
    Array.isArray(v)
      ? v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).slice(0, 20)
      : [];
  return {
    ozet: typeof o.ozet === "string" ? o.ozet.trim() : "",
    yapabildigi: dizi(o.yapabildigi),
    kabulEder: dizi(o.kabulEder),
    istemez: dizi(o.istemez),
    guclu: dizi(o.guclu),
    aramaTerimleri: dizi(o.aramaTerimleri).slice(0, 12),
  };
}

/** Modelden gelen öneri listesini güvenli hâle getirir */
export function onerileriDogrula(ham: unknown): ProfilOnerisi[] {
  if (!Array.isArray(ham)) return [];
  return ham
    .map((o) => {
      const x = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
      return {
        is: typeof x.is === "string" ? x.is.trim() : "",
        neden: typeof x.neden === "string" ? x.neden.trim() : "",
      };
    })
    .filter((o) => o.is)
    .slice(0, 8);
}

export function profilBosMu(p: KariyerProfili | null | undefined): boolean {
  return !p || (!p.ozet && !p.yapabildigi.length && !p.kabulEder.length);
}

/** Profili değerlendirme prompt'una girecek düz metne çevirir */
export function profilMetni(p: KariyerProfili): string {
  const satir = (baslik: string, ogeler: string[]) =>
    ogeler.length ? `${baslik}:\n${ogeler.map((o) => `- ${o}`).join("\n")}` : "";
  return [
    p.ozet,
    satir("Yapabildiği işler", p.yapabildigi),
    satir("Kabul edeceği işler", p.kabulEder),
    satir("İstemedikleri", p.istemez),
    satir("Güçlü yanları", p.guclu),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Son başvuruya kalan gün (bugün dahil değil): 0 = bugün son gün, negatif = geçti, null = tarih yok */
export function kalanGun(sonBasvuru: string | null | undefined, simdi = new Date()): number | null {
  if (!sonBasvuru) return null;
  const son = new Date(sonBasvuru.slice(0, 10) + "T23:59:59+03:00"); // Türkiye günü
  if (Number.isNaN(son.getTime())) return null;
  return Math.floor((son.getTime() - simdi.getTime()) / 86_400_000);
}

/** "son başvuru 24 Eyl (5 gün)"; geçmişse "son başvuru geçti" */
export function sonBasvuruMetni(sonBasvuru: string | null | undefined): string | null {
  const kalan = kalanGun(sonBasvuru);
  if (kalan === null) return null;
  const tarih = new Date(sonBasvuru!.slice(0, 10) + "T12:00:00").toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
  if (kalan < 0) return "son başvuru geçti";
  if (kalan === 0) return `son başvuru bugün (${tarih})`;
  return `son başvuru ${tarih} (${kalan} gün)`;
}

export function tarihMetni(dateStr: string): string {
  const fark = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (fark < 3600) return `${Math.max(1, Math.floor(fark / 60))} dk önce`;
  if (fark < 86400) return `${Math.floor(fark / 3600)} saat önce`;
  const gun = Math.floor(fark / 86400);
  return gun < 7 ? `${gun} gün önce` : `${Math.floor(gun / 7)} hafta önce`;
}

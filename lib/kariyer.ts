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
  /** Facts she types in herself (birth date, height, licence, certificates…); never produced by the model */
  kisisel?: KisiselBilgiler;
}

/** "var" / "yok"; empty = she has not said, so the ad's condition stays something to check */
export type VarYok = "var" | "yok" | "";

export interface KpssPuani {
  yil: number;
  /** "P93", "P94", "P3" … */
  tur: string;
  puan: number;
}

/**
 * Personal facts public ads ask for (12.12.2026 research: boy-kilo was 39% of the
 * "kontrol et" items, then certificates, typing speed and P94). Every field is optional:
 * an empty field means unknown, never "no". Stored inside kariyer_profil.profil, so no
 * schema change; profile regeneration keeps it (it is not the model's output).
 */
export interface KisiselBilgiler {
  /** YYYY-AA-GG */
  dogumTarihi: string;
  boyCm: number | null;
  kiloKg: number | null;
  /** Licence classes she already holds ("B") */
  ehliyetSiniflari: string[];
  /** Class she is preparing for */
  ehliyetHazirlik: string;
  /** When she expects to get it, YYYY-AA */
  ehliyetTahmini: string;
  /** Scores besides the Tercih Rehberi P93 (P94, older years) */
  kpssPuanlari: KpssPuani[];
  /** She has no KPSS score other than the ones listed */
  baskaKpssYok: boolean;
  liseTuru: string;
  liseAlani: string;
  sertifikalar: {
    bilgisayar: VarYok;
    transkriptBilgisayar: VarYok;
    daktilo: VarYok;
    ozelGuvenlik: VarYok;
    ilkYardim: VarYok;
  };
  digerSertifikalar: string[];
  /** Words typed in 3 minutes */
  klavyeKelime: number | null;
  klavyeDuzen: "F" | "Q" | "";
  kamuDurumu: "" | "yok" | "4B" | "4C" | "kadrolu" | "isci";
  son1YildaFesih: VarYok;
  ikametIl: string;
  ikametIlce: string;
  /** Since when, YYYY-AA */
  ikametBaslangic: string;
  /** YYYY-AA */
  mezuniyetTarihi: string;
  /** Out of 100 */
  diplomaNotu: number | null;
  vardiya: "" | "evet" | "hayir";
}

export const SERTIFIKA_ETIKETI: Record<keyof KisiselBilgiler["sertifikalar"], string> = {
  bilgisayar: "Bilgisayar işletmenliği sertifikası (MEB ya da kamu onaylı)",
  transkriptBilgisayar: "Transkriptte bilgisayar dersi",
  daktilo: "Daktilo ya da klavye sertifikası",
  ozelGuvenlik: "Özel güvenlik kimlik kartı",
  ilkYardim: "İlk yardım sertifikası",
};

export const BOS_KISISEL: KisiselBilgiler = {
  dogumTarihi: "",
  boyCm: null,
  kiloKg: null,
  ehliyetSiniflari: [],
  ehliyetHazirlik: "",
  ehliyetTahmini: "",
  kpssPuanlari: [],
  baskaKpssYok: false,
  liseTuru: "",
  liseAlani: "",
  sertifikalar: { bilgisayar: "", transkriptBilgisayar: "", daktilo: "", ozelGuvenlik: "", ilkYardim: "" },
  digerSertifikalar: [],
  klavyeKelime: null,
  klavyeDuzen: "",
  kamuDurumu: "",
  son1YildaFesih: "",
  ikametIl: "",
  ikametIlce: "",
  ikametBaslangic: "",
  mezuniyetTarihi: "",
  diplomaNotu: null,
  vardiya: "",
};

/**
 * Bölüm ablama açık mı? Vercel'de NEXT_PUBLIC_KARIYER_ACIK=false iken ana
 * sayfada "yakında" olarak durur, /kariyer "yakında" ekranı gösterir. Tarayıcı
 * (worker) bundan bağımsız çalışmaya devam eder — açıldığı gün liste dolu olsun.
 * Geliştiren kişi /kariyer?onizleme=1 ile açar (tarayıcıda kalıcı).
 */
export const KARIYER_ACIK = process.env.NEXT_PUBLIC_KARIYER_ACIK !== "false";
export const ONIZLEME_ANAHTARI = "kariyer-onizleme";

export type Kaynak = "iskur" | "ilangov" | "kariyerkapisi" | "kamuilan" | "yerelyonetim" | "iskurkamu" | "iskurkurumdisi" | "adalet" | "osym" | "pomem" | "linkedin" | "jooble" | "careerjet" | "isbul" | "eleman" | "kariyer" | "indeed" | "eposta";
export type Karar = "bildir" | "ozet" | "listele" | "ele";

/** Arayüzde ve e-postada görünen kaynak adı */
export const KAYNAK_ETIKETI: Record<string, string> = {
  iskur: "İŞKUR",
  ilangov: "ilan.gov.tr",
  kariyerkapisi: "Kariyer Kapısı",
  kamuilan: "Kamu İlan",
  yerelyonetim: "Yerel Yönetimler",
  iskurkamu: "İŞKUR Kamu İlanları",
  iskurkurumdisi: "İŞKUR Kurum Dışı Kamu İşçi",
  adalet: "Adalet Bakanlığı",
  osym: "ÖSYM",
  pomem: "Polis Akademisi (POMEM)",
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

/**
 * First line of the description of an ad from İŞKUR's "Kurum Dışı Kamu İşçi Alım İlanları"
 * section (worker/kaynaklar/iskurkamu.ts): employers outside the public-worker regulation
 * (municipal companies, foundations) that take applications themselves
 */
export const ISKUR_KURUM_DISI_NOTU =
  "[Kurum dışı kamu işçi ilanı (belediye şirketi, vakıf vb.): başvuru İŞKUR e-Şube'den değil, doğrudan ilanı veren kuruma yapılır.]";

/**
 * Prefix of kariyer_taramalar.hata on a scan that finished but had a partial failure (one
 * province or detail request failed, a model error). Such a scan counts as done for the
 * source's interval, the breakage alert and the site's source panel; only a thrown scan
 * (no prefix) is a failure. Written by worker/ana.ts.
 */
export const TARAMA_UYARISI = "UYARI: ";

/** The scan row's hata stands for a failed scan (not empty, not a partial-failure warning) */
export const taramaDustuMu = (hata: string | null | undefined): boolean => !!hata && !hata.startsWith(TARAMA_UYARISI);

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

// --- Practical fields of a scored ad (prompt v2) ----------------------------------------

/** What she needs to act on an ad without opening it; stored in kariyer_eslesmeler.olcum.ek */
export interface IlanEki {
  uygunKadro?: string;
  basvuruYolu?: string;
  belgeler?: string[];
  sinavTarihi?: string;
  dogrula?: string[];
}

const BASVURU_YOLLARI = ["e-Devlet", "Kariyer Kapısı", "şahsen", "posta", "kurum sitesi", "ÖSYM"];

/** Model output (or a stored olcum.ek) -> IlanEki; null when nothing usable is in it */
export function ekDogrula(ham: unknown): IlanEki | null {
  const o = (ham && typeof ham === "object" ? ham : {}) as Record<string, unknown>;
  const metin = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
  const liste = (v: unknown, adet: number) =>
    Array.isArray(v) ? v.map((x) => metin(x, 60)).filter((x): x is string => !!x).slice(0, adet) : [];
  const ek: IlanEki = {
    uygunKadro: metin(o.uygunKadro, 80),
    basvuruYolu: typeof o.basvuruYolu === "string" && BASVURU_YOLLARI.includes(o.basvuruYolu) ? o.basvuruYolu : undefined,
    belgeler: liste(o.belgeler, 5),
    sinavTarihi: typeof o.sinavTarihi === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.sinavTarihi) ? o.sinavTarihi : undefined,
    dogrula: liste(o.dogrula, 3),
  };
  if (!ek.belgeler?.length) delete ek.belgeler;
  if (!ek.dogrula?.length) delete ek.dogrula;
  for (const k of Object.keys(ek) as (keyof IlanEki)[]) if (ek[k] === undefined) delete ek[k];
  return Object.keys(ek).length ? ek : null;
}

// --- Card wording ------------------------------------------------------------------------

/** Kept in capitals when an ALL-CAPS title is rewritten */
const KISALTMALAR = new Set(
  "KPSS TÜBA TCDD SGK MEB SSB YTB KVKK İŞKUR ÖSYM HSK DSİ PTT TRT MKE KGM TÜİK TÜBİTAK AFAD RTÜK BDDK SPK EPDK İSKİ İETT ASKİ İZSU TSE AB VHKİ TBMM DHMİ TEİAŞ TEDAŞ BOTAŞ TPAO ASELSAN TMO ESK GİH II III IV".split(" ")
);
const KUCUK_SOZCUKLER = new Set(["ve", "ile", "için", "veya", "ya", "da", "de"]);

/** "HAKİMLER VE SAVCILAR KURULU" -> "Hakimler ve Savcılar Kurulu"; text that is not mostly capitals is returned as it is */
export function okunurYazim(metin: string): string {
  const sade = metin.replace(/\s+/g, " ").trim().replace(/^T\.\s?C\.\s*/, "");
  const harfler = sade.match(/\p{L}/gu) ?? [];
  const buyuk = sade.match(/\p{Lu}/gu) ?? [];
  if (harfler.length < 4 || buyuk.length / harfler.length < 0.7) return sade;
  return sade
    .split(" ")
    .map((sozcuk, i) => {
      const ciplak = sozcuk.replace(/^[^\p{L}\d]+|[^\p{L}\d.]+$/gu, "");
      if (KISALTMALAR.has(ciplak) || /\d/.test(sozcuk)) return sozcuk;
      // Dotted abbreviations (A.Ş., J.GN.K.LIĞI) and bracketed ones, unless it is a province: "KARŞIYAKA (İZMİR)"
      if (/\p{Lu}\.\p{Lu}/u.test(sozcuk)) return sozcuk;
      if (/^\([\p{Lu}.]{2,6}\)$/u.test(sozcuk) && !ILLER.has(sadelestir(ciplak))) return sozcuk;
      // "SGK'YA" -> "SGK'ya"
      const kesme = sozcuk.search(/['’]/);
      if (kesme > 0 && KISALTMALAR.has(sozcuk.slice(0, kesme))) return sozcuk.slice(0, kesme) + sozcuk.slice(kesme).toLocaleLowerCase("tr");
      const kucuk = sozcuk.toLocaleLowerCase("tr");
      if (i > 0 && KUCUK_SOZCUKLER.has(kucuk)) return kucuk;
      // First letter of the word and of each part after a hyphen, slash or bracket
      return kucuk.replace(/(^|[-–/("“])(\p{L})/gu, (_, on: string, harf: string) => on + harf.toLocaleUpperCase("tr"));
    })
    .join(" ");
}

/**
 * The announcement's title without the institution it starts with, which the card shows
 * on its own line: "HAKİMLER VE SAVCILAR KURULU: 8 MEMUR ALACAK" -> "8 Memur Alacak",
 * "… Belediye Başkanlığına İlk Defa Atanmak Üzere Memur Alım İlanı" -> "Memur Alım İlanı".
 */
export function kisaBaslik(baslik: string, sirket: string | null | undefined): string {
  // "T.C. …" and "TOKAT İLİ Tanoba Belediye …": yerelyonetim.ts keeps the province out of sirket
  let kalan = baslik.replace(/\s+/g, " ").trim().replace(/^T\.\s?C\.\s*/, "");
  const tam = kalan;
  const kurum = (sirket ?? "").replace(/\s+/g, " ").trim().replace(/^T\.\s?C\.\s*/, "");
  const ilsiz = kalan.replace(/^\p{L}+ (?:İLİ|İli) /u, "");
  // Turkish lower-casing keeps the length (İ -> i, I -> ı), so a cut lands on the original
  const kucuk = (x: string) => x.toLocaleLowerCase("tr");
  if (kurum && kucuk(ilsiz).startsWith(kucuk(kurum))) kalan = ilsiz;
  // Twice: Kariyer Kapısı writes "KURUM - KURUM 5 Personel Alımı"
  // The repeat may be the shorter name ("X ÜNİVERSİTESİ REKTÖRLÜĞÜ - X ÜNİVERSİTESİ …")
  const kisaKurum = kurum.match(/^.+?(?:kurumu|üniversitesi|bakanlığı)(?= )/i)?.[0] ?? kurum.match(/^.+?(?:KURUMU|ÜNİVERSİTESİ|BAKANLIĞI)(?= )/)?.[0] ?? kurum;
  for (let i = 0; i < 2 && kurum; i++) {
    const ad = [kurum, ...(i > 0 ? [kisaKurum] : [])].find((a) => kucuk(kalan).startsWith(kucuk(a)));
    if (!ad) break;
    kalan = kalan
      .slice(ad.length)
      .replace(/^['’]?\p{L}{0,5}(?!\p{L})/u, "") // a case ending glued to the name ("Başkanlığı|na")
      .replace(/^[\s:–—,.-]+/, "");
    // The stored name can be shorter than the one in the title ("… Adli Tıp Kurumu| Başkanlığı")
    const devam = kucuk(kalan).match(/^(?:başkanlığı|rektörlüğü|(?:genel |il )?müdürlüğü|genel sekreterliği|a\.ş\.)\p{L}{0,5}(?!\p{L})/u);
    if (devam) kalan = kalan.slice(devam[0].length).replace(/^[\s:–—,.-]+/, "");
  }
  const atamasiz = /^ilk defa atanmak üzere /.test(kucuk(kalan)) ? kalan.slice("ilk defa atanmak üzere ".length) : kalan;
  if (atamasiz.length >= 8) kalan = atamasiz;
  return okunurYazim(kalan.length >= 8 ? kalan : tam);
}

/** olcum.ek.uygunKadro ("Zabıta Memuru (Kadın) · önlisans · P93 ≥ 70") -> the post and its terms */
export function kadroAyir(uygunKadro: string | undefined): { kadro: string | null; sart: string | null } {
  const parcalar = (uygunKadro ?? "").split(" · ").map((x) => x.trim()).filter(Boolean);
  // A value that starts with a term names no post
  const kadroVar = parcalar.length > 0 && !/^(ön ?lisans|lisans|lise|ortaöğretim|herhangi|p ?\d{1,2}\b|kpss)/i.test(parcalar[0]);
  const kadro = kadroVar ? okunurYazim(parcalar[0]) : null;
  const sart = parcalar
    .slice(kadroVar ? 1 : 0)
    .join(" · ")
    .replace(/\s*(≥|>=)\s*/g, " en az ");
  return { kadro, sart: sart ? sart.charAt(0).toLocaleUpperCase("tr") + sart.slice(1) : null };
}

// --- Same announcement on several official sites ---------------------------------------
//
// One public intake is republished by ilan.gov.tr, Kariyer Kapısı, Kamu İlan, İŞKUR Kamu
// and the institution's own site, and each copy is stored and scored on its own
// (measured 09.12.2026: 21 of 86 e-mailed public ads were copies; Gelir İdaresi and HSK
// went out three times each). These copies are recognised here at READ time, for the
// list and the e-mails; nothing is merged or deleted in the database.
//
// The earlier "similar title" dedup was dropped for false positives (worker/degerlendir.ts):
// two different calls of one university. So this one is strict: same deadline day, the
// institution names contained in each other, and titles that do not contradict (another
// role, another post count). An institution can open several calls with one deadline
// (Gelir İdaresi, 09.12.2026: tekniker, avukat, destek personeli), and those stay apart.

/** Words that only dress an institution's name; dropped before comparing */
const KURUM_KALIBI = new Set([
  "t", "c", "tc", "baskanligi", "baskanligina", "baskanligindan", "baskanlik", "baskani", "belediye", "belediyesi",
  "belediyesine", "belediyesinden", "rektorlugu", "rektorlugune", "rektorlugunden", "genel", "mudurlugu", "mudurlugune",
  "mudurlugunden", "sekreterligi", "bakanligi", "a", "s", "ve", "il", "ili", "ilcesi",
]);
/** Words that may stand in front of the same institution's name on one site only ("Cumhurbaşkanlığı Milli Saraylar", "İstanbul Zeytinburnu") */
const KURUM_ONEKI = new Set([
  "cumhurbaskanligi", "adalet", "icisleri", "disisleri", "saglik", "hazine", "maliye", "tarim", "orman", "ticaret",
  "ulastirma", "altyapi", "kultur", "turizm", "aile", "sosyal", "hizmetler", "calisma", "milli", "egitim",
  "genclik", "spor", "enerji", "tabii", "kaynaklar", "sanayi", "teknoloji", "cevre", "sehircilik", "iklim", "degisikligi",
]);
/** Distinct roles in a title; a title without any is a generic "personel alım ilanı" */
const ROLLER: [string, RegExp][] = [
  ["tekniker", /\btekniker/],
  ["teknisyen", /\bteknisyen/],
  ["avukat", /\bavukat/],
  ["muhendis", /\bmuhendis/],
  ["mimar", /\bmimar\b/],
  ["programci", /\bprogramci|\bcozumleyici|\bbilisim personel/],
  ["zabita", /\bzabita\b/],
  ["itfaiye", /\bitfaiye/],
  ["destek", /\bdestek personel/],
  ["koruma", /\bkoruma ve guvenlik|\bguvenlik gorevlisi/],
  ["infaz", /\binfaz/],
  ["sofor", /\bsofor|\bsurucu/],
  ["saglik", /\bhemsire|\bebe\b|\bsaglik personel|\bsaglik teknikeri/],
  ["katip", /\bzabit katib|\bicra katib|\bkatip\b|\bkatibi\b/],
  ["mubasir", /\bmubasir/],
  // Military and security posts: one institution opens several of them with one deadline
  // (MSB, 13.12.2026: uzman erbaş and sözleşmeli er calls, both closing 29.12; under one
  // shared role each call matched the other's copies and nothing was grouped). Only post
  // names, never words of an institution's name (jandarma, sahil güvenlik, emniyet,
  // "Astsubay Meslek Yüksekokulu", "Subay Orduevi", "Uzman Jandarma Okulu", "POMEM
  // Müdürlüğü"): a role shared through the name would join two calls of that institution.
  ["uzmanerbas", /\buzman erbas/],
  // Singular only: "Sözleşmeli Erler (Şoför)" keeps its old roles, so it does not join a
  // bare "Sözleşmeli Er Temini" of that day through this role (never looser than before)
  ["sozlesmelier", /\bsozlesmeli er\b/],
  ["uzmanjandarma", /\buzman jandarma(?! okul)/],
  ["astsubay", /\bastsubay(?! meslek| hazirlama| okul| orduev)/],
  ["subay", /\bsubay(?! orduev)/],
  ["bekci", /\bbekci/],
  ["polis", /\bpolis memur|\bpolis adayi/],
  ["korucu", /\bguvenlik korucu/],
  ["muhafaza", /\bmuhafaza memur/],
  ["akademik", /\bogretim (uyesi|elemani|gorevlisi)|\barastirma gorevlisi/],
  ["isci", /\bsurekli isci|\bisci alim/],
  ["denetci", /\bdenetci|\bmufettis/],
  // The posts an associate-degree holder applies to most: named, so a title with one of
  // them never counts as "generic" and absorbs another call of the same institution
  ["buro", /\bburo (personel|memur)/],
  ["vhki", /\bveri hazirlama|\bbilgisayar isletmen/],
  ["memur", /\bmemur\b/],
  ["sekreter", /\bsekreter\b/],
];

/**
 * The military and security post roles above. They may only tell two calls apart, never
 * join them: two titles that also name other roles, and share none of those, are two
 * calls even when they name the same post ("Astsubay Temini (Teknisyen)" and "Astsubay
 * Temini (Sağlık Personeli)"), and two titles that both name posts, and share none, are
 * two calls whatever else they share. Before these roles existed such titles did not match, and
 * copy grouping must not become looser in general (owner decision, 13.12.2026).
 */
const GOREV_ROLLERI = new Set(["uzmanerbas", "sozlesmelier", "uzmanjandarma", "astsubay", "subay", "bekci", "polis", "korucu", "muhafaza"]);

export interface DuyuruBilgisi {
  kaynak: string;
  baslik: string;
  sirket: string | null;
  son_basvuru: string | null;
}

/** Institution name as a set of meaningful words; from `sirket`, else the title before ":" or " - " */
function kurumKelimeleri(d: DuyuruBilgisi): Set<string> {
  const ham = d.sirket?.trim() || d.baslik.split(/:| - /)[0];
  return new Set(sadelestir(ham.replace(/[âÂ]/g, "a").replace(/[îÎ]/g, "i").replace(/[ûÛ]/g, "u")).split(" ").filter((k) => k && !KURUM_KALIBI.has(k)));
}

/**
 * True when the names are equal, or one is the other plus a ministry prefix and the
 * shorter one still has two meaningful words. Province words never count as a prefix:
 * they separate a ministry from its provincial directorate and two municipalities with
 * one district name (Ankara/Adıyaman Gölbaşı); "İstanbul Zeytinburnu" vs "Zeytinburnu"
 * then stays two cards, and a duplicate is the cheaper mistake.
 */
function ayniKurum(a: Set<string>, b: Set<string>): boolean {
  const [kucuk, buyuk] = a.size <= b.size ? [a, b] : [b, a];
  if (!kucuk.size) return false;
  for (const k of kucuk) if (!buyuk.has(k)) return false;
  if (buyuk.size === kucuk.size) return true;
  if (kucuk.size < 2) return false;
  for (const k of buyuk) if (!kucuk.has(k) && !KURUM_ONEKI.has(k)) return false;
  return true;
}

/** Same institution and same deadline day: such ads may be copies, or one institution's separate calls */
export function ayniKurumGunu(a: DuyuruBilgisi, b: DuyuruBilgisi): boolean {
  const gun = a.son_basvuru?.slice(0, 10);
  return !!gun && gun === b.son_basvuru?.slice(0, 10) && ayniKurum(kurumKelimeleri(a), kurumKelimeleri(b));
}

/** Contract type named in a title; a sözleşmeli call and an işçi call are never one announcement */
function istihdamTuru(baslik: string): "isci" | "sozlesmeli" | null {
  const s = sadelestir(baslik);
  return /\bisci\b/.test(s) ? "isci" : /\bsozlesmeli\b/.test(s) ? "sozlesmeli" : null;
}

export function roller(baslik: string): Set<string> {
  const s = sadelestir(baslik.replace(/[âÂ]/g, "a"));
  return new Set(ROLLER.filter(([, d]) => d.test(s)).map(([r]) => r));
}

/** "38 SÖZLEŞMELİ PERSONEL", "8 MEMUR"; not "2026/2 SÖZLEŞMELİ" or "4-B SÖZLEŞMELİ" */
function kadroSayisi(baslik: string): number | null {
  const m = baslik.toLocaleLowerCase("tr").match(/(?<![\d/.\-])(\d{1,5})\s+(?:adet\s+|kişilik\s+)?(?:sözleşmeli|memur|personel|zabıta|işçi|uzman|tekniker|kişi|kadro|pozisyon|avukat|mühendis|öğretim|araştırma|sürekli|daimi|geçici)/);
  return m ? Number(m[1]) : null;
}

/** Could these two stored ads be copies of one announcement? Never for two ads of one site. */
export function ayniDuyuruMu(a: DuyuruBilgisi, b: DuyuruBilgisi): boolean {
  if (a.kaynak === b.kaynak) return false;
  // İŞKUR job-search ads are single vacancies, not announcements republished elsewhere
  if (a.kaynak === "iskur" || b.kaynak === "iskur") return false;
  if (!ayniKurumGunu(a, b)) return false;
  const turA = istihdamTuru(a.baslik);
  const turB = istihdamTuru(b.baslik);
  if (turA && turB && turA !== turB) return false;
  const sayiA = kadroSayisi(a.baslik);
  const sayiB = kadroSayisi(b.baslik);
  if (sayiA !== null && sayiB !== null && sayiA !== sayiB) return false;
  const rolA = roller(a.baslik);
  const rolB = roller(b.baslik);
  // A shared post role never joins titles whose other roles differ (GOREV_ROLLERI)
  const digerA = [...rolA].filter((r) => !GOREV_ROLLERI.has(r));
  const digerB = [...rolB].filter((r) => !GOREV_ROLLERI.has(r));
  if (digerA.length && digerB.length && !digerA.some((r) => digerB.includes(r))) return false;
  // Nor titles that both name a post and share none ("Astsubay Temini (Tekniker)" and
  // "Subay Temini (Tekniker)" are two calls even though both name tekniker)
  const gorevA = [...rolA].filter((r) => GOREV_ROLLERI.has(r));
  const gorevB = [...rolB].filter((r) => GOREV_ROLLERI.has(r));
  if (gorevA.length && gorevB.length && !gorevA.some((r) => gorevB.includes(r))) return false;
  return !rolA.size || !rolB.size || [...rolA].some((r) => rolB.has(r));
}

/**
 * Groups copies of one announcement. An ad joins a group only if it matches EVERY
 * member (so a generic "personel alım ilanı" cannot chain a tekniker call to an
 * avukat call) and only ONE group; an ad that fits two groups stays alone. Order of
 * the input is kept inside each group; groups come in the order of their first ad.
 */
/**
 * Which site's copy of an announcement a link should open (user decision, 10.12.2026):
 * where she can apply and read first. Kariyer Kapısı takes the application itself;
 * İŞKUR Kamu opens a bare PDF; Kamu İlan has no address per ad and opens its home page.
 */
const SITE_SIRASI = ["kariyerkapisi", "ilangov", "yerelyonetim", "adalet", "osym", "pomem", "iskur", "iskurkamu", "iskurkurumdisi", "kamuilan"];

/** The copy to open, by site; undefined when none has an address */
export function acilacakKopya<T extends { kaynak: string; url?: string | null }>(kopyalar: T[]): T | undefined {
  const sira = (k: T) => (SITE_SIRASI.includes(k.kaynak) ? SITE_SIRASI.indexOf(k.kaynak) : SITE_SIRASI.length);
  return kopyalar.filter((k) => k.url).sort((a, b) => sira(a) - sira(b))[0];
}

export function duyuruGruplari<T>(ogeler: T[], bilgi: (o: T) => DuyuruBilgisi): T[][] {
  const gruplar: T[][] = [];
  for (const o of ogeler) {
    const b = bilgi(o);
    const uyan = b.son_basvuru ? gruplar.filter((g) => g.every((u) => ayniDuyuruMu(b, bilgi(u)))) : [];
    if (uyan.length === 1) uyan[0].push(o);
    else gruplar.push([o]);
  }
  return gruplar;
}

/** Every member's roles together; null when one names none (a generic title may stand for any call) */
function grupRolleri<T>(grup: T[], bilgi: (o: T) => DuyuruBilgisi): Set<string> | null {
  const hepsi = new Set<string>();
  for (const o of grup) {
    const r = roller(bilgi(o).baslik);
    if (!r.size) return null;
    r.forEach((x) => hepsi.add(x));
  }
  return hepsi;
}

/**
 * The hands-off rule of the worker steps that act on a whole group (scoring the copies
 * together, mail suppression, closing the copies of a cancelled call): true when the
 * group's institution has another group with the same deadline day, because a copy may
 * then belong to the other call. Exception (13.12.2026, MSB uzman erbaş and sözleşmeli er
 * calls closing the same day): every member of every such group, this one included, names
 * a role, and this group's roles share none with any other such group's. Then no title
 * can stand for the other call, and the group is safe to act on. Nothing else is loosened:
 * one generic title in any of the groups keeps the old rule.
 */
export function baskaCagriKarisabilir<T>(gruplar: T[][], grup: T[], bilgi: (o: T) => DuyuruBilgisi): boolean {
  const digerleri = gruplar.filter((g) => g !== grup && ayniKurumGunu(bilgi(g[0]), bilgi(grup[0])));
  if (!digerleri.length) return false;
  const bizim = grupRolleri(grup, bilgi);
  if (!bizim) return true;
  return digerleri.some((g) => {
    const onlarin = grupRolleri(g, bilgi);
    return !onlarin || [...onlarin].some((r) => bizim.has(r));
  });
}

/**
 * Collectors' note for an ad whose text is only on the institution's site and was not
 * read (worker/kaynaklar/kariyerkapisi.ts, Kariyer Kapısı ilanTipi 2). Keep in step.
 */
export const KURUM_SITESI_NOTU = "İlan metni kurum sitesinde:";

/**
 * PostgREST filter (for `.or()`) on kariyer_ilanlar: ads whose text was not read at all
 * (no text, or only the "on the institution's site" note). Lets a list find such copies
 * without loading every ad's full text; same rule as metniOkunmadiMi.
 */
export const METINSIZ_KOSULU = `aciklama.is.null,aciklama.eq."",aciklama.like."*${KURUM_SITESI_NOTU}*"`;

/**
 * Part of every note a collector writes IN PLACE of an ad's text when nothing of it was
 * read (worker/kaynaklar/iskur.ts DETAY_OKUNAMADI_NOTU, the file notes of iskurkamu.ts and
 * kamuilan.ts). Keep in step with them.
 */
export const YALNIZ_BASLIK_NOTU = "yalnız başlık biliniyor";

/**
 * Part of the note of an İŞKUR ad that has no file at all (worker/kaynaklar/iskurkamu.ts
 * DOSYA_YOK_NOTU; worker/yenidenoku.ts DOSYASIZ). Nothing was left unread there: the title
 * is the whole ad. Such an ad counts as read and is listed and mailed with its score (user
 * decision, 15.12.2026), although its note says "title only" and its ham.pdf is false.
 */
export const DOSYASIZ_NOTU = "İlanın dosyası yok";

/**
 * METINSIZ_KOSULU plus the ads whose PDF was not read (ham.pdf = false; written by the
 * kamuilan, iskurkamu and iskurkurumdisi collectors, and true again once a re-read
 * succeeds) and the ones whose text is only a collector's "title only" note (an İŞKUR ad
 * whose detail page did not open has no ham.pdf), except the ads that have no file at all
 * (DOSYASIZ_NOTU). The site does not list an announcement none of whose copies was read
 * (app/kariyer/page.tsx okunmadiGizliMi) rather than show a score guessed from the title,
 * and the scorer follows the same rule (worker/degerlendir.ts okunmadanMi). On 15.12.2026
 * this was exactly the set of open ads with under 300 characters.
 */
export const OKUNMADI_KOSULU = `${METINSIZ_KOSULU},and(aciklama.not.like."*${DOSYASIZ_NOTU}*",or(ham->>pdf.eq.false,aciklama.like."*${YALNIZ_BASLIK_NOTU}*"))`;

/**
 * True when nothing of the ad's text was read: no text, or only the note that it is on
 * the institution's site. Such a copy was scored from its title, so it must not speak for
 * a group over a copy whose text was read (MSB uzman erbaş, 13.12.2026: the title-only
 * Kariyer Kapısı copy showed 55 while the read Kamu İlan copy was "ele": men only).
 */
export function metniOkunmadiMi(aciklama: string | null | undefined): boolean {
  const metin = (aciklama ?? "").trim();
  return !metin || metin.includes(KURUM_SITESI_NOTU);
}

/**
 * May this read copy's verdict count against a title-only copy of the same announcement?
 * Not when the verdict came from the title rules or the mechanical filter ("Filtre: …",
 * duyuruEngeli: follow-up, academic, görevde yükselme) or from the title pre-check ("Ön
 * eleme: …", the text was not read): such a row says nothing about the call the other copy
 * stands for, and worker/degerlendir.ts kopyalariBul never counts it as a copy either.
 */
export function okunanKararVerebilirMi(e: { gerekce: string | null; kaynak: string; baslik: string }): boolean {
  const gerekce = (e.gerekce ?? "").trim();
  if (gerekce.startsWith("Filtre:") || gerekce.startsWith("Ön eleme:")) return false;
  return !duyuruEngeli({ kaynak: e.kaynak as Kaynak, baslik: e.baslik }, { onlisans: true });
}

/**
 * The read copies (`okunanlar`) of a group decide for its title-only copies (`metinsizler`)
 * only when the grouping is unambiguous: every title in the group names a role (a generic
 * title matches any call), each read copy shares a role with each title-only one, and the
 * institution's other groups of that deadline day cannot be mixed in (baskaCagriKarisabilir;
 * `gruplar` must hold `grup` itself). Shared by the site's cards (app/kariyer/page.tsx) and
 * the Son günler reminder (worker/bildir.ts), so both judge one group the same way.
 */
export function okunanKopyaSozSahibiMi<T>(
  gruplar: T[][],
  grup: T[],
  okunanlar: T[],
  metinsizler: T[],
  bilgi: (o: T) => DuyuruBilgisi
): boolean {
  if (!okunanlar.length || !metinsizler.length) return false;
  if (!grupRolleri(grup, bilgi)) return false;
  const ortakRol = (a: T, b: T) => {
    const rb = roller(bilgi(b).baslik);
    return [...roller(bilgi(a).baslik)].some((r) => rb.has(r));
  };
  if (!okunanlar.every((o) => metinsizler.every((m) => ortakRol(o, m)))) return false;
  return !baskaCagriKarisabilir(gruplar, grup, bilgi);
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

// Associate-degree spellings on the folded text (sadelestir): "Ön-Lisans", "Ön Lisans",
// "önlisans", "ÖN LİSANS", "ON LISANS", "Meslek Yüksek Okulu", "Meslek Yüksekokulu", "MYO".
// The lower-cased patterns below missed the hyphen, the split "Yüksek Okulu" and MYO, and
// mixed ads were dropped as bachelor's-only (audit 13.12.2026).
const ONLISANS_SADE = /\bon ?lisans|\bmeslek yuksek ?okul|\bmyo\b/;

/** True when the profile text says the person holds an associate degree */
export function onlisansProfiliMi(profil: Pick<KariyerProfili, "ozet" | "guclu">): boolean {
  return ONLISANS_SADE.test(sadelestir([profil.ozet, ...profil.guclu].join(" ")));
}

// Associate degree, high school or their KPSS score types (P93 önlisans, P94 ortaöğretim):
// if any of these appears, at least one post may accept her, so the model reads it.
// The associate-degree spellings are also tried on the folded text (ONLISANS_SADE).
const ONLISANS_KABUL = /ön ?lisans|onlisans|p ?93\b|meslek yüksekokul|iki yıllık|2 yıllık|ortaöğretim|ortaogretim|\blise\b|lise mezun|p ?94\b|ilköğretim/;
// Bachelor's-only signals. The lookbehind keeps "önlisans", "ön lisans" and "ön-lisans mezunu"
// from matching "lisans mezunu".
// "lisans düzeyinde eğitim veren" and the loose KPSS…P3 form (covers "KPSSP3" and "KPSS (B) … P3")
// were added 12.11.2026: a 162-post sözleşmeli kütüphaneci ad (lisans only) slipped through.
const YALNIZ_LISANS =
  /(?<!ön[\s\-‐‑–]?)lisans (?:düzeyinde |programından |programlarından |bölümünden |bölümlerinden )?mezun|fakülte(?:si|lerin)?[^.\n]{0,40}mezun|dört yıllık|4 yıllık|lisans düzeyinde eğitim veren|kpss[^.\n]{0,40}p ?3\b|\bp ?3 puan|kpss p ?(?:[1-4][0-9])\b/;

/**
 * Mechanical education check for an associate-degree holder: the job is dropped
 * only when its text asks for a bachelor's (or a bachelor-level KPSS score type)
 * and nowhere mentions önlisans, high school or P93/P94. Mixed announcements
 * (one post for önlisans, others for lisans) go to the model.
 * Measured 10.11.2026 on 942 scored jobs: drops 31, none of the 16 the model
 * scored 40+, highest dropped score 15 (already rejected by the model for the
 * same reason).
 */
export function egitimEngeli(ilan: Pick<HamIlan, "baslik" | "aciklama"> & Partial<Pick<HamIlan, "kaynak" | "ham">>): string | null {
  // Whitespace collapsed: PDF text breaks lines mid-phrase ("Lisans düzeyinde\neğitim veren"
  // slipped past the patterns, 09.12.2026)
  const metin = `${ilan.baslik}\n${ilan.aciklama ?? ""}`.toLocaleLowerCase("tr").replace(/\s+/g, " ");
  if (!YALNIZ_LISANS.test(metin) || ONLISANS_KABUL.test(metin) || ONLISANS_SADE.test(sadelestir(metin))) return null;
  // A text known to be partial may have lost exactly the önlisans post; the model decides
  if (metinEksikMi(ilan)) return null;
  return "ilan yalnızca lisans (dört yıllık) mezunu istiyor, önlisans geçmiyor";
}

/**
 * Lengths at which older collectors cut a text without saying so: ilan.gov.tr's page
 * text (24,000), the model-window copy (12,000), the old store cap (30,000). Measured
 * 12.12.2026: 10 open ilan.gov.tr ads ended at exactly 12,000 characters, no marker.
 */
const ESKI_KESIM_BOYLARI = new Set([12_000, 24_000, 30_000]);
/**
 * Notes the collectors leave when part of an ad was not read (worker/kaynaklar/ekler.ts
 * ekOzeti and kes, kamuilan.ts, iskurkamu.ts, kariyerkapisi.ts, adalet.ts, osym.ts).
 * Folded to lower case like egitimEngeli's text.
 */
// Whole word: ad prose says "okunamadığı takdirde", which is no gap
const EKSIK_NOTU = /(?:kısaltıldı|okunamadı|okunmadı)(?![a-zçğıöşü])/;
/**
 * Skips that never hold the posts' education rules: forms and the candidate/result
 * lists (personal data, never downloaded). Removed before EKSIK_NOTU is tried, or
 * nearly every ad with a "Başvuru Formu" would count as partial. Since 12.12.2026 forms
 * are read; one that still was not ("(form, okunmadı: sınır)", "(form, okunmadı: HTTP
 * 404)") is no gap, as before. A regulation that was not read stays a gap: an
 * "… Esaslar" file can carry the conditions.
 */
const KASITLI_ATLAMA = /\((?:form|liste), okunmadı(?::[^)]*)?\)|sonuç\/aday listesi okunmadı/g;
/** Attachment states (worker/kaynaklar/ekler.ts EkKaydi.durum) that leave nothing out */
const TAM_OKUNAN_EK = new Set(["okundu", "gorselOkundu"]);
/** Sources whose collector stores ham.ekSurumu once it reads attachments */
const EK_OKUYAN_KAYNAKLAR = new Set<string>(["ilangov", "adalet", "yerelyonetim", "kariyerkapisi", "kamuilan", "iskurkamu", "iskurkurumdisi", "osym", "pomem"]);

/**
 * True when the stored ad text is known not to be the whole announcement: a cut marker,
 * an unread/unreadable note, a length an old collector cut at, or an attachment that
 * ham records as not (fully) read. Mechanical eliminations must not trust such a text:
 * the missing part may be the one post she can apply to (Tarım ve Orman, 12.12.2026:
 * the Büro Personeli row was past a 10,000-character cut).
 */
export function metinEksikMi(ilan: Pick<HamIlan, "aciklama"> & Partial<Pick<HamIlan, "kaynak" | "ham">>): boolean {
  const metin = ilan.aciklama ?? "";
  if (ESKI_KESIM_BOYLARI.has(metin.length) || ESKI_KESIM_BOYLARI.has(metin.trimEnd().length)) return true;
  if (EKSIK_NOTU.test(metin.toLocaleLowerCase("tr").replace(/\s+/g, " ").replace(KASITLI_ATLAMA, " "))) return true;
  if (!ilan.ham || typeof ilan.ham !== "object") return false;
  const h = ilan.ham as { ekler?: unknown; okunmayanEkSayisi?: unknown; ekSurumu?: unknown };
  // Kariyer Kapısı follow-ups list their files without reading them
  if (Number(h.okunmayanEkSayisi) > 0) return true;
  // Stored before the attachment reader existed: the files were never opened
  if (ilan.kaynak && EK_OKUYAN_KAYNAKLAR.has(ilan.kaynak) && h.ekSurumu === undefined) return true;
  if (!Array.isArray(h.ekler)) return false;
  return h.ekler.some((e) => {
    const k = (e ?? {}) as { durum?: unknown; sinif?: unknown };
    if (typeof k.durum !== "string" || TAM_OKUNAN_EK.has(k.durum)) return false;
    // Candidate lists are skipped on purpose; forms hold no education rules, so a form
    // that could not be read is no gap either (forms are read since 12.12.2026)
    return !(k.sinif === "form" || k.sinif === "kisisel");
  });
}

// Title-only checks for announcements that are not an opening she can apply to. Measured
// 09.12.2026: Kariyer Kapısı's "… Sözlü Sınavına İlişkin Duyuru" rows scored 60-65 and went
// out in the digest; 51 academic-only titles cost $0.65 and none scored 25+. Same idea as
// worker/kaynaklar/adalet.ts TAKIP, which leaves "Ek İlan" alone on purpose (it can add
// posts); so does this. ÖSYM rows are never touched: their "tercih" announcements are the
// KPSS placement rounds.
//
// Fail-open: a title that names an intake ("… Alımı", "… alacak", "istihdam") is dropped
// only with an unmistakable follow-up phrase; "2022 KPSS Sonuçlarına Göre … Alım İlanı",
// "Alım İlanı ve İstenilen Belgeler", "İptal Edilen İlanın Yerine 5 Personel Alımı" are
// openings and go on to the model, which scores a mere notice low anyway.
const TAKIP_DUYURUSU =
  /\bsonuc(u|lari)?\b(?! ?(na|una|larina)? gore)(?! belirlenecek)|\bitiraz|sinavi?na iliskin|sinava girmeye hak|gireceklere|hak kazanan|basari listesi\b|aday listesi|istenile(cek|n) belge|evrak teslim|\byedek (olarak|aday|liste)|\biptal|ertelen|duzeltme duyurusu/;
const KESIN_TAKIP =
  /sinavi?na iliskin|sonuc(u|lari)? (ilan|duyuru|listesi)|hak kazanan|sinava girmeye hak|gireceklere|aday listesi|evrak teslim|\bitiraz|\byedek (olarak|aday|liste)/;
const ALIM_ILANI = /\balim|\balinacak|\balacak|\bistihdam/;
const GOREVDE_YUKSELME = /gorevde yukselme|unvan degisikligi/;
const AKADEMIK = /ogretim (uyesi|uyeleri|elemani|elemanlari|gorevlisi|gorevlileri)|arastirma gorevlisi|arastirma gorevlileri|akademik personel/g;
/** What may stand next to academic titles in an academic-only call; anything else is another post, and the ad goes on */
const AKADEMIK_DOLGU =
  /\b(ve|ile|alim|alimi|alimina|ilan|ilani|ilanlari|duyuru|duyurusu|kadro|kadrolari|kadrosu|kadrolarina|icin|universitesi|universitesinden|rektorlugu|rektorlugunden|sayili|yili|yeni|ek|norm|alacak|alinacak|\d+)\b/g;

// An intake that names how it ranks applicants: "2024 KPSS (B) Sonuçlarına Göre Memur Alımı",
// "KPSS Puan Sırasına Göre Sözleşmeli Personel Alım İlanı". The collectors' bare "sonuç" and
// "puan sırasına göre" rules dropped such ads without a trace (audit 13.12.2026).
const SIRALAMA_OLCUSU = /\bsonuc(?:u|lari)?n?a gore\b|\b(?:puan|basari) sira(?:lama)?sina gore\b/g;
const ALIM_KELIMESI = /\balim|\balin|\balacak|\bistihdam|\bpersonel temin/;
// What a results or follow-up notice says besides the ranking phrase: "Sonuç Duyurusu",
// "Sınav Sonuçları", "Asil ve Yedek Listesi", "Mülakat Sonucu", "Kesin Sonuç", "Atamaya Hak
// Kazananlar", call-ups, objections, documents, cancellations. Also lists ("Nihai Liste",
// "Başarılı Adaylar", "Kabul Edilen"), exam dates and places ("Mülakat Tarihleri", "Sözlü
// Sınav Duyurusu"), appointments ("Atama İşlemleri", "Göreve Başlaması", "Alınan Personel",
// "Yerleştirilen Adaylar", "İşe Alım Belgeleri"). Not a bare "sözlü sınav"/"mülakat": an
// intake names its exam ("… Puan Sırasına Göre Sözlü Sınav ile Personel Alımı"); "ekli
// liste" is an intake's table.
const TAKIP_IZI = new RegExp(
  [
    /\bsonuc|kazan|\basil\b|\byedek\b|listesi|basari sira|\bcagri|cagrilan|cagirilan|\bdavet|katilacak|girecek|\bitiraz|evrak/.source,
    /istenile(?:cek|n) belge|sinavi?na iliskin|\bkura\b|yerlesen|yerlestirme|\btercih|kayit islem|kesin kayit|\biptal|duzeltme|ertele/.source,
    /(?<!ekli )\bliste\b|basarili aday|kabul edil|\bnihai\b|(?:mulakat|sozlu sinav|\bsinav) (?:tarih|yer|giris|sonuc|duyuru|takvim|program)/.source,
    /\batama (?:islem|sonuc|liste)|\batan(?:an|mis)\b|\balinan\b|goreve basla|yerlestiril|ise alim belge/.source,
  ].join("|")
);

const sapkasizKatla = (metin: string) => sadelestir(metin.replace(/[âÂ]/g, "a").replace(/[îÎ]/g, "i").replace(/[ûÛ]/g, "u"));

/**
 * Folded text without its ranking phrase ("KPSS sonuçlarına göre", "puan sırasına göre"):
 * what a title says besides how an intake ranks applicants (worker/kaynaklar/ekler.ts
 * kisiselListeMi, ekSinifi)
 */
export function siralamaOlcusuz(metin: string): string {
  return sapkasizKatla(metin).replace(SIRALAMA_OLCUSU, " ").replace(/\s+/g, " ").trim();
}

/**
 * True when a title (or slug, or file name) is an intake whose only "sonuç" / "puan sırası"
 * is the basis it ranks applicants by. Shared by the collectors' follow-up checks
 * (yerelyonetim, kamuilan, iskurkamu, adalet, ilangov, kariyerkapisi) and the attachment
 * classes (worker/kaynaklar/ekler.ts), so such an ad is stored and its files are read.
 * Genuine result notices stay follow-ups: any result, list, call-up or document word
 * outside the ranking phrase keeps this false.
 */
export function sonucaGoreAlimMi(baslik: string): boolean {
  const s = sapkasizKatla(baslik);
  if (!new RegExp(SIRALAMA_OLCUSU.source).test(s)) return false;
  const kalan = s.replace(SIRALAMA_OLCUSU, " ");
  return ALIM_KELIMESI.test(kalan) && !TAKIP_IZI.test(kalan);
}

/** Why the announcement is not an opening for her, from its title alone; null = read it */
export function duyuruEngeli(
  ilan: Pick<HamIlan, "kaynak" | "baslik"> & Partial<Pick<HamIlan, "ham">>,
  profil?: Pick<FiltreProfili, "onlisans">
): string | null {
  if (ilan.kaynak === "osym") return null;
  // The collector already knows it is a follow-up (worker/kaynaklar/adalet.ts duyuruTuru, checked
  // against all 350 cte titles): its title usually names the intake too ("… Alımı Sınav
  // Sonuçları"), which the fail-open title check below lets through, and the ad then
  // waited for a model call and looked open for good
  if ((ilan.ham as { tur?: unknown } | null | undefined)?.tur === "takip") {
    return "başvuru ilanı değil, önceki bir alımın takip duyurusu (sınav, sonuç, belge)";
  }
  const b = sadelestir(ilan.baslik.replace(/[âÂ]/g, "a").replace(/[îÎ]/g, "i").replace(/[ûÛ]/g, "u"));
  if (GOREVDE_YUKSELME.test(b)) return "görevde yükselme ilanı, yalnızca kurumun kendi personeline açık";
  if (TAKIP_DUYURUSU.test(b) && (!ALIM_ILANI.test(b) || KESIN_TAKIP.test(b))) {
    return "başvuru ilanı değil, önceki bir ilanın duyurusu (sınav, sonuç, belge)";
  }
  if (profil?.onlisans && new RegExp(AKADEMIK.source).test(b)) {
    // Only when nothing but academic titles, the university's name and filler is left
    const kalan = b
      .replace(AKADEMIK, " ")
      .replace(/\b[a-z]+ (teknik )?(universitesi|rektorlugu)\b/g, " ")
      .replace(AKADEMIK_DOLGU, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!kalan) return "yalnızca akademik kadro (öğretim üyesi/elemanı), önlisansla başvurulamaz";
  }
  return null;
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
  const duyuru = duyuruEngeli(ilan, profil);
  if (duyuru) return duyuru;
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
    ...(o.kisisel !== undefined ? { kisisel: kisiselDogrula(o.kisisel) } : {}),
  };
}

/** Cleans what the form (or an old row) sent; anything out of range becomes "unknown" */
export function kisiselDogrula(ham: unknown): KisiselBilgiler {
  const o = (ham && typeof ham === "object" ? ham : {}) as Record<string, unknown>;
  const yazi = (v: unknown, enFazla = 60) => (typeof v === "string" ? v.trim().slice(0, enFazla) : "");
  const sayi = (v: unknown, alt: number, ust: number) => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(",", ".")) : NaN;
    return Number.isFinite(n) && n >= alt && n <= ust ? Math.round(n * 100) / 100 : null;
  };
  const tarih = (v: unknown, gunlu: boolean) => {
    const s = yazi(v, 10);
    return (gunlu ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}$/).test(s) ? s : "";
  };
  const varYok = (v: unknown): VarYok => (v === "var" || v === "yok" ? v : "");
  const secim = <T extends string>(v: unknown, izinli: readonly T[]): T | "" => (izinli.includes(v as T) ? (v as T) : "");
  const s = (o.sertifikalar && typeof o.sertifikalar === "object" ? o.sertifikalar : {}) as Record<string, unknown>;
  const liste = (v: unknown, n: number) =>
    Array.isArray(v) ? [...new Set(v.map((x) => yazi(x, 40)).filter(Boolean))].slice(0, n) : [];
  const puanlar = Array.isArray(o.kpssPuanlari)
    ? o.kpssPuanlari
        .map((p) => {
          const x = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
          const tur = yazi(x.tur, 8).toLocaleUpperCase("tr-TR").replace(/\s+/g, "");
          const yil = sayi(x.yil, 2000, 2100);
          const puan = sayi(x.puan, 0, 120);
          return tur && yil !== null && puan !== null ? { yil, tur, puan } : null;
        })
        .filter((p): p is KpssPuani => p !== null)
        .slice(0, 8)
    : [];
  return {
    dogumTarihi: tarih(o.dogumTarihi, true),
    boyCm: sayi(o.boyCm, 120, 220),
    kiloKg: sayi(o.kiloKg, 30, 200),
    ehliyetSiniflari: liste(o.ehliyetSiniflari, 8).map((x) => x.toLocaleUpperCase("tr-TR")),
    ehliyetHazirlik: yazi(o.ehliyetHazirlik, 6).toLocaleUpperCase("tr-TR"),
    ehliyetTahmini: tarih(o.ehliyetTahmini, false),
    kpssPuanlari: puanlar,
    baskaKpssYok: o.baskaKpssYok === true,
    liseTuru: yazi(o.liseTuru),
    liseAlani: yazi(o.liseAlani),
    sertifikalar: {
      bilgisayar: varYok(s.bilgisayar),
      transkriptBilgisayar: varYok(s.transkriptBilgisayar),
      daktilo: varYok(s.daktilo),
      ozelGuvenlik: varYok(s.ozelGuvenlik),
      ilkYardim: varYok(s.ilkYardim),
    },
    digerSertifikalar: liste(o.digerSertifikalar, 10),
    klavyeKelime: sayi(o.klavyeKelime, 1, 400),
    klavyeDuzen: secim(o.klavyeDuzen, ["F", "Q"] as const),
    kamuDurumu: secim(o.kamuDurumu, ["yok", "4B", "4C", "kadrolu", "isci"] as const),
    son1YildaFesih: varYok(o.son1YildaFesih),
    ikametIl: yazi(o.ikametIl, 40),
    ikametIlce: yazi(o.ikametIlce, 40),
    ikametBaslangic: tarih(o.ikametBaslangic, false),
    mezuniyetTarihi: tarih(o.mezuniyetTarihi, false),
    diplomaNotu: sayi(o.diplomaNotu, 0, 100),
    vardiya: secim(o.vardiya, ["evet", "hayir"] as const),
  };
}

/** Age in full years on a date (YYYY-AA-GG strings); null when the birth date is unknown */
export function yasHesapla(dogumTarihi: string, gun: Date = new Date()): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dogumTarihi);
  if (!m) return null;
  const [y, a, g] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const bugun = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(gun).split("-").map(Number);
  let yas = bugun[0] - y;
  if (bugun[1] < a || (bugun[1] === a && bugun[2] < g)) yas--;
  return yas >= 0 && yas < 120 ? yas : null;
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

/**
 * The deadline with its closing hour when one is known: "YYYY-MM-DD" or
 * "YYYY-MM-DDTHH:MM" (Turkey time). The hour is Kariyer Kapısı's ham.bitTarih and counts
 * only while its day equals son_basvuru: an extended ad may still hold the old hour in
 * ham. 23:59 means the end of the day (no hour is shown); 00:00 closes the day before.
 */
export function sonBasvuruAni(sonBasvuru: string | null | undefined, bitTarih?: unknown): string | null {
  const gun = sonBasvuru?.slice(0, 10);
  if (!gun || !/^\d{4}-\d{2}-\d{2}$/.test(gun)) return null;
  const m = typeof bitTarih === "string" ? /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d)(?::\d{2}(?:\.\d+)?)?$/.exec(bitTarih) : null;
  if (!m || m[1] !== gun || m[2] === "23:59") return gun;
  if (m[2] === "00:00") return new Date(Date.parse(`${gun}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return `${gun}T${m[2]}`;
}

/** "17:00" from a deadline that carries an hour (sonBasvuruAni), else null */
export const sonSaati = (son: string | null | undefined): string | null =>
  son ? (/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})$/.exec(son)?.[1] ?? null) : null;

/** The earlier of two deadlines; a day without an hour ends after every hour of that day */
export function erkenSon(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a || !b) return a || b || null;
  const sira = (s: string) => (s.length === 10 ? `${s}T24:00` : s);
  return sira(b) < sira(a) ? b : a;
}

/** "17:00'ye kadar", "13:00'e kadar", "17:30'a kadar": the suffix follows the last number said */
export function saateKadar(saat: string): string {
  const [s, d] = saat.split(":").map(Number);
  const n = d || s;
  const ek = n % 10 ? ["", "e", "ye", "e", "e", "e", "ya", "ye", "e", "a"][n % 10] : ["a", "a", "ye", "a", "a", "ye"][Math.floor(n / 10)];
  return `${saat}'${ek} kadar`;
}

/**
 * Son başvuruya kalan gün (bugün dahil değil): 0 = bugün son gün, negatif = geçti, null =
 * tarih yok. A deadline with an hour (sonBasvuruAni) has passed once that hour is over.
 */
export function kalanGun(sonBasvuru: string | null | undefined, simdi = new Date()): number | null {
  if (!sonBasvuru) return null;
  const gun = sonBasvuru.slice(0, 10);
  const gunSonu = new Date(gun + "T23:59:59+03:00"); // Türkiye günü
  if (Number.isNaN(gunSonu.getTime())) return null;
  const kalan = Math.floor((gunSonu.getTime() - simdi.getTime()) / 86_400_000);
  const saat = sonSaati(sonBasvuru);
  if (kalan === 0 && saat && simdi.getTime() >= Date.parse(`${gun}T${saat}:00+03:00`)) return -1;
  return kalan;
}

/** "son başvuru 24 Eyl (5 gün)", saatliyse "son başvuru 18 Ara 17:00'ye kadar (3 gün)"; geçmişse "son başvuru geçti" */
export function sonBasvuruMetni(sonBasvuru: string | null | undefined): string | null {
  const kalan = kalanGun(sonBasvuru);
  if (kalan === null) return null;
  const tarih = new Date(sonBasvuru!.slice(0, 10) + "T12:00:00").toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
  const saat = sonSaati(sonBasvuru);
  const kadar = saat ? ` ${saateKadar(saat)}` : "";
  if (kalan < 0) return "son başvuru geçti";
  if (kalan === 0) return `son başvuru bugün${kadar} (${tarih})`;
  return `son başvuru ${tarih}${kadar} (${kalan} gün)`;
}

export function tarihMetni(dateStr: string): string {
  const fark = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (fark < 3600) return `${Math.max(1, Math.floor(fark / 60))} dk önce`;
  if (fark < 86400) return `${Math.floor(fark / 3600)} saat önce`;
  const gun = Math.floor(fark / 86400);
  return gun < 7 ? `${gun} gün önce` : `${Math.floor(gun / 7)} hafta önce`;
}

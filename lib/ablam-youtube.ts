// Ablam YouTube — paylaşılan tipler, sabitler ve saf yardımcılar.
// Arayüz (app/youtube) buradan okur; üretimi yapan stüdyo Python (gece/gece/worker.py)
// aynı durum sözlüğünü kendi tarafında tutar — ikisini birlikte değiştir.

/**
 * Bölüm ablama açık mı? Vercel'de NEXT_PUBLIC_YOUTUBE_ACIK=false iken ana
 * sayfada görünmez, /youtube "yakında" ekranı gösterir. Geliştiren kişi
 * /youtube?onizleme=1 ile açar (tarayıcıda kalıcı). Kariyer ile aynı desen.
 */
export const YOUTUBE_ACIK = process.env.NEXT_PUBLIC_YOUTUBE_ACIK !== "false";
export const YT_ONIZLEME_ANAHTARI = "youtube-onizleme";

/** Stüdyo bu süre sessiz kalırsa "çevrimdışı" sayılır (her turda nabız atıyor, tur 20 sn) */
export const NABIZ_ESIGI_MS = 3 * 60_000;

export type Durum =
  | "oneri"
  | "bekliyor"
  | "senaryo"
  | "senaryo_onay"
  | "onaylandi"
  | "ses"
  | "render"
  | "hazir"
  | "yayinla"
  | "yayinda"
  | "hata";

export type Gizlilik = "unlisted" | "public" | "private";
export type ShortsDurum = "bekliyor" | "uretiliyor" | "onay" | "yayinla" | "yayinda" | "hata";

/**
 * Shorts tanıtım fragmanı (tablo: youtube_shorts, db/youtube-shorts-2.sql). Bölüm başına birkaç tane (sira 1, 2…):
 * stüdyo bölümün kendi anlatımından kesit üretir, uzun videolar gibi onay beklemeden planlar.
 */
export interface Shorts {
  id: string;
  bolum_id: string;
  sira: number;
  durum: ShortsDurum;
  baslik: string | null;
  metin: string | null;
  /** Sitede izlenen hafif önizleme (Storage youtube/shorts/<id>.mp4) */
  url: string | null;
  youtube_id: string | null;
  yayin_zamani: string | null;
  hata: string | null;
  created_at: string;
  updated_at: string;
}

export type DublajDurum = "bekliyor" | "uretiliyor" | "hazir" | "yuklendi" | "hata";

/**
 * Dublaj (tablo: youtube_dublajlar, db/youtube-dublaj.sql): aynı videoya başka dilde ses parçası. Stüdyo o dilde
 * metni yazar, seslendirir; başlık/açıklama ve altyazıyı videoya kendisi ekler. Ses dosyası ve o dildeki kapak
 * Drive'a konur, YouTube Studio'dan elle eklenir ("hazir"); eklenince sitede "yuklendi" işaretlenir.
 */
export interface Dublaj {
  id: string;
  bolum_id: string;
  dil: string;
  durum: DublajDurum;
  ilerleme: number | null;
  adim: string | null;
  baslik: string | null;
  kelime: number | null;
  sure_sn: number | null;
  drive_url: string | null;
  kapak_url: string | null;
  onizleme_url: string | null;
  gunluk: string[] | null;
  hata: string | null;
  created_at: string;
  updated_at: string;
}

export const DUBLAJ_DIL_ADI: Record<string, string> = { ko: "Korece", az: "Kadın sesi" };
// Studio adds these by itself (second voice of the same Turkish script, uploaded by the PC Studio automation): no "hazırla" button
export const OTOMATIK_DUBLAJ: string[] = ["az"];

/** Yeni bölüm yayına girince stüdyonun açtığı Shorts sayısı (gece config [shorts] adet ile aynı) */
export const SHORTS_ADET = 2;
export type LoopDurum = "bekliyor" | "uretiliyor" | "hazir" | "hata";

/** Sahne — bölümlerin arkasında dönen loop görsel (tablo: youtube_sahneler) */
export interface Sahne {
  id: string;
  ad: string;
  aciklama: string | null;
  sahne: string;
  loop_dosya: string | null;
  loop_durum: LoopDurum;
  kapak_url: string | null;
  /** loop'un 3 tur oynayan 720p önizlemesi (Storage); null = henüz yok, "" = üretilemedi */
  onizleme_url: string | null;
  hata: string | null;
  /** dolu: sahne bu bölümün konusundan otomatik üretildi (db/youtube-bolum-sahnesi.sql) */
  bolum_id?: string | null;
  created_at: string;
  updated_at: string;
}

/** Sahnenin üretilmiş bölümlerde kaç kez kullanıldığı */
export function sahneKullanimi(sahneId: string, bolumler: Pick<Bolum, "sahne_id" | "durum">[]): number {
  const uretilmis = ["render", "hazir", "yayinla", "yayinda"];
  return bolumler.filter((b) => b.sahne_id === sahneId && uretilmis.includes(b.durum)).length;
}

/** Senaryo ve başlık üslubu */
export type Kalip = "aciklayici" | "deneyim";
export const KALIP_ETIKETI: Record<Kalip, string> = {
  aciklayici: "Açıklayıcı — soru sorar, adım adım cevaplar",
  deneyim: "Deneyim — bir mekânda bir gece, saat saat",
};

/** Seri — konu evreni + senaryo kalıbı + süre + kapak stili (tablo: youtube_seriler). Sahne bölüme özel üretilir. */
export interface Seri {
  id: string;
  ad: string;
  aciklama: string | null;
  kalip: Kalip;
  /** eski alanlar: sahne artık bölüme özel üretiliyor, seriye bağlı değil */
  sahne_id: string | null;
  sahne_idler: string[] | null;
  sure_dk: number;
  /** Seriye özel kapak stili (İngilizce, teknik + palet). Boşsa stil konudan seçilir. */
  kapak_stil: string | null;
  oynatma_listesi: string | null;
  /** true: yeni senaryo yazılmaz; yayındaki bölümler tek uzun videoda birleştirilir (db/youtube-buyume.sql) */
  derleme?: boolean;
  created_at: string;
  updated_at: string;
}

export interface Bolum {
  id: string;
  seri_id: string | null;
  /** üretimde kullanılan sahne; boşsa serininki */
  sahne_id: string | null;
  /** true: sahne bu bölüm için elle seçildi, dönüşüm dokunmaz */
  sahne_elle: boolean;
  konu: string;
  sure_dk: number;
  durum: Durum;
  adim: string | null;
  ilerleme: number;
  baslik: string | null;
  senaryo_md: string | null;
  kelime: number | null;
  sure_sn: number | null;
  bolumler: { title: string; start: number }[] | null;
  yt_baslik: string | null;
  yt_aciklama: string | null;
  yt_etiketler: string[];
  gizlilik: Gizlilik;
  /** Planlı yayın (ISO). Dolu: gizli yüklenir, YouTube o anda herkese açar. */
  yayin_zamani: string | null;
  /** Tam otomasyon: senaryo onayı beklenmez, video hazır olunca düğme beklemeden yüklenir */
  otomatik_yukle: boolean;
  onizleme_url: string | null;
  youtube_id: string | null;
  youtube_url: string | null;
  drive_url: string | null;
  thumbnail_url: string | null;
  /** A/B testi için ikinci kapak (YouTube'a gönderilmez; Studio "Test ve karşılaştır"a elle yüklenir) */
  kapak_b_url?: string | null;
  /** true: stüdyo kapağı (yeniden) üretiyor; bitince false + thumbnail_url */
  kapak_istek: boolean;
  /** true: stüdyo başlık/açıklamayı YouTube'a yazıyor; bitince false */
  yt_guncelle: boolean;
  /** Senaryodan önce web'den çıkarılan bilgi dosyası (markdown); araştırma kapalıysa null */
  arastirma_md: string | null;
  /** Derleme bölümünde arka arkaya eklenen bölümler (sırasıyla) */
  derleme_idler?: string[];
  /** Yüklemeden önceki teknik kontrol */
  kalite?: KaliteRaporu | null;
  /** YouTube istatistikleri (stüdyo birkaç saatte bir günceller; veriler 2-3 gün gecikmeli) */
  istatistik?: Istatistik | null;
  istatistik_zaman?: string | null;
  hata: string | null;
  gunluk: string[];
  created_at: string;
  updated_at: string;
}

export interface KaliteKontrolu {
  ad: string;
  durum: "ok" | "uyari" | "hata";
  detay: string;
}
export interface KaliteRaporu {
  sonuc: "ok" | "uyari" | "hata";
  zaman: string;
  kontroller: KaliteKontrolu[];
}

export interface Istatistik {
  goruntulenme?: number;
  izlenme_dk?: number;
  ort_sure_sn?: number;
  ort_yuzde?: number;
  abone?: number;
  begeni?: number;
  gosterim?: number;
  /** yüzde (4.2 = %4,2); gösterim verisi yoksa null */
  tiklanma_orani?: number | null;
}

/** 1234 → "1,2 B" */
export const sayiBicimle = (n: number) => new Intl.NumberFormat("tr-TR", { notation: "compact", maximumFractionDigits: 1 }).format(n);

/** Derlemeye eklenebilir: yüklenmiş, sesi stüdyoda duran, kendisi derleme olmayan bölüm */
export const derlemeyeUygun = (b: Bolum) => b.durum === "yayinda" && !!b.youtube_id && !(b.derleme_idler?.length) && !!b.sure_sn;

/** Harcama kaydı (tablo: youtube_maliyet) — üç sistemi birden gösteren gizli /maliyet sayfası okur */
export type MaliyetKalemi = "arastirma" | "senaryo" | "ses" | "sahne" | "kapak" | "metin";
export const KALEM_ETIKETI: Record<MaliyetKalemi, string> = {
  arastirma: "Araştırma",
  senaryo: "Senaryo",
  ses: "Seslendirme",
  sahne: "Sahne",
  kapak: "Kapak",
  metin: "Başlık ve diğer metinler",
};
export interface MaliyetKaydi {
  id: string;
  zaman: string;
  kalem: MaliyetKalemi;
  tutar: number;
  bolum_id: string | null;
  sahne_id: string | null;
  aciklama: string | null;
  /** eski günlüklerden sonradan çıkarılmış kayıt */
  tahmini: boolean;
}

/** 1.234 → "$1.23" */
export const dolar = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Haftalık rapor (tablo: youtube_raporlar, db/youtube-rapor.sql): stüdyo her pazartesi yazar (gece/rapor.py) */
export interface Rapor {
  id: string;
  /** Haftanın pazartesisi (YYYY-AA-GG) */
  hafta: string;
  /** Markdown: "## " başlıklar, "- " maddeler */
  metin: string | null;
  created_at: string;
}

export interface Nabiz {
  son_gorulme: string | null;
  mesaj: string | null;
  makine: string | null;
}

/** Ekranda görünen durum etiketi ve rengi. Renk sınıfları Tailwind; tema değişkenleri accent. */
export const DURUM_BILGISI: Record<Durum, { etiket: string; ton: "bekle" | "calis" | "onay" | "hazir" | "yayin" | "hata" }> = {
  oneri: { etiket: "Öneri", ton: "onay" },
  bekliyor: { etiket: "Sırada", ton: "bekle" },
  senaryo: { etiket: "Senaryo yazılıyor", ton: "calis" },
  senaryo_onay: { etiket: "Onayını bekliyor", ton: "onay" },
  onaylandi: { etiket: "Sırada", ton: "bekle" },
  ses: { etiket: "Seslendiriliyor", ton: "calis" },
  render: { etiket: "Video hazırlanıyor", ton: "calis" },
  hazir: { etiket: "Yüklemeye hazır", ton: "hazir" },
  yayinla: { etiket: "YouTube'a yükleniyor", ton: "calis" },
  yayinda: { etiket: "YouTube'a yüklendi", ton: "yayin" },
  hata: { etiket: "Hata", ton: "hata" },
};

/**
 * Stüdyonun boş yayın gününe açtığı konu önerisi (durum "oneri"): ONERI_SAAT bekler, dokunulmazsa üretime girer;
 * yayına yetişmesi için en geç yayından ONERI_URETIM_PAYI_SAAT önce. gece/worker.py ile aynı sayılar.
 */
export const ONERI_SAAT = 24;
export const ONERI_URETIM_PAYI_SAAT = 72; // 2026-11-16: 8 → 72 (YouTube may process the second-voice audio track for over a day)
export function oneriBaslangici(b: Pick<Bolum, "created_at" | "yayin_zamani">): Date {
  const bas = new Date(b.created_at).getTime() + ONERI_SAAT * 3_600_000;
  const sinir = b.yayin_zamani ? new Date(b.yayin_zamani).getTime() - ONERI_URETIM_PAYI_SAAT * 3_600_000 : Infinity;
  return new Date(Math.min(bas, sinir));
}

/** Stüdyonun çalıştığı (ilerleme çubuğu anlamlı) durumlar */
export const CALISAN_DURUMLAR: Durum[] = ["senaryo", "ses", "render", "yayinla"];

export const SURE_SECENEKLERI = [30, 45, 60, 90, 120] as const;

/** Yeni bölüm formundaki yayın seçimi */
export type YayinModu = "elle" | "hemen" | "planli";
export const YAYIN_MODU_ETIKETI: Record<YayinModu, string> = {
  elle: "Hazır olunca ben yüklerim",
  hemen: "Hazır olunca hemen yayınla",
  planli: "Hazır olunca şu tarihte yayınla",
};

/** Yayındaki bölümün gerçek durumu: yüklenmiş olmak ile herkese açık olmak aynı şey değil. */
export function yayinDurumu(b: Pick<Bolum, "durum" | "gizlilik" | "yayin_zamani">): string {
  if (b.yayin_zamani && new Date(b.yayin_zamani).getTime() > Date.now()) {
    return `Planlandı · ${tarihBicimle(b.yayin_zamani)}`;
  }
  return { public: "Herkese açık", unlisted: "Yüklendi · liste dışı", private: "Yüklendi · gizli" }[b.gizlilik];
}

/** Yüklenmiş Shorts fragmanının durumu: planlı (tarih gelecekte) ya da yayında */
export function shortsYayinDurumu(s: Pick<Shorts, "yayin_zamani">): string {
  if (s.yayin_zamani && new Date(s.yayin_zamani).getTime() > Date.now()) {
    return `Planlandı · ${tarihBicimle(s.yayin_zamani)}`;
  }
  return "Yayında";
}

/** yayinda + gelecekte yayin_zamani → YouTube'da planlı bekliyor */
export function planliMi(b: Pick<Bolum, "durum" | "yayin_zamani">): boolean {
  return b.durum === "yayinda" && !!b.yayin_zamani && new Date(b.yayin_zamani).getTime() > Date.now();
}

/** Haftalık yayın düzeni: günler (0 = Pazar … 6 = Cumartesi) ve saat. Takvim boş günleri buna göre gösterir. */
export const YAYIN_GUNLERI = [4, 0]; // perşembe, pazar (2026-11-26: yeniden haftada 2 bölüm; 15-26 Kasım arası 3 idi)
export const YAYIN_SAATI = 20;
/** Önerilen boş gün en az bu kadar saat sonra olsun (90 dk'lık bölüm ~1,5 saatte üretiliyor; sıra ve pay) */
export const URETIM_PAYI_SAAT = 6;

/** Yerel takvim günü anahtarı */
export const gunAnahtari = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** İçinde bulunulan haftanın pazartesisi, 00:00 */
export function haftaBasi(t: number): Date {
  const d = new Date(t);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Yayın düzenindeki ilk boş gün (yayın saatinde); üretime yetişecek kadar ileride olanlardan */
export function siradakiBosGun(bolumler: Pick<Bolum, "yayin_zamani">[], simdi: number): Date | null {
  const dolu = new Set(bolumler.filter((b) => b.yayin_zamani).map((b) => gunAnahtari(new Date(b.yayin_zamani!))));
  const d = new Date(simdi);
  d.setHours(YAYIN_SAATI, 0, 0, 0);
  for (let i = 0; i < 60; i++, d.setDate(d.getDate() + 1)) {
    if (YAYIN_GUNLERI.includes(d.getDay()) && !dolu.has(gunAnahtari(d)) && d.getTime() >= simdi + URETIM_PAYI_SAAT * 3_600_000) {
      return new Date(d);
    }
  }
  return null;
}

/** "24 Eyl 21:00" */
export function tarihBicimle(iso: string): string {
  return new Date(iso).toLocaleString("tr-TR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** datetime-local girdisi için yerel saatte "YYYY-MM-DDTHH:mm" (varsayılan: yarın 21:00) */
export function yerelTarihGirdisi(d: Date = varsayilanYayinZamani()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function varsayilanYayinZamani(): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(21, 0, 0, 0);
  return d;
}

export const GIZLILIK_ETIKETI: Record<Gizlilik, string> = {
  unlisted: "Liste dışı (linki olan görür)",
  public: "Herkese açık",
  private: "Gizli",
};

/** 3725 → "1:02:05", 185 → "3:05" */
export function sureBicimle(saniye: number | null | undefined): string {
  if (saniye == null) return "";
  const s = Math.round(saniye);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sn = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sn).padStart(2, "0")}` : `${m}:${String(sn).padStart(2, "0")}`;
}

export function zamanOnce(iso: string): string {
  const sn = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (sn < 60) return "az önce";
  const dk = Math.floor(sn / 60);
  if (dk < 60) return `${dk} dk önce`;
  const saat = Math.floor(dk / 60);
  if (saat < 24) return `${saat} saat önce`;
  const gun = Math.floor(saat / 24);
  if (gun < 7) return `${gun} gün önce`;
  return new Date(iso).toLocaleDateString("tr-TR", { day: "numeric", month: "long" });
}

/**
 * Senaryo markdown'ının kaba sağlaması — ablam düzenlerken başlığı ya da
 * bölüm başlıklarını silerse stüdyo bölümleyemez. Boş dizi = sorun yok.
 */
export function senaryoyuDogrula(md: string): string[] {
  const sorunlar: string[] = [];
  const satirlar = md.split("\n");
  if (!satirlar.some((s) => /^#\s+\S/.test(s))) sorunlar.push('Başlık satırı yok ("# Başlık" ile başlamalı).');
  const bolum = satirlar.filter((s) => /^##\s+\S/.test(s)).length;
  if (bolum < 2) sorunlar.push('En az iki "## Bölüm" başlığı olmalı.');
  const kelime = md.replace(/^#.*$/gm, "").split(/\s+/).filter(Boolean).length;
  if (kelime < 200) sorunlar.push("Metin çok kısa.");
  return sorunlar;
}

export const kelimeSay = (md: string) => md.replace(/^#.*$/gm, "").split(/\s+/).filter(Boolean).length;

/**
 * Hata sonrası "tekrar dene" hangi durumdan sürsün? Stüdyo hatayı aşama ön
 * ekiyle yazar ("[yukleme] ...", "[uretim] ...", "[senaryo] ..."); yükleme
 * hatasında video zaten hazır, baştan üretmek gereksiz.
 */
export function tekrarDeneDurumu(b: Pick<Bolum, "hata" | "senaryo_md" | "onizleme_url">): Durum {
  const h = b.hata ?? "";
  // Yükleme düştüyse video hazır: panele dön, ablam düğmeye yeniden basar
  if (h.startsWith("[yukleme]") && b.onizleme_url) return "hazir";
  if (h.startsWith("[senaryo]") || !b.senaryo_md) return "bekliyor";
  return "onaylandi";
}

/** Ekranda ön ek gösterilmesin */
export const hataMetni = (h: string | null) => (h ?? "").replace(/^\[[a-z]+\]\s*/, "");

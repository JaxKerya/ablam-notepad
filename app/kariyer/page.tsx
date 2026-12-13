"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  ArrowLeft,
  Briefcase,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheckBig,
  ListChecks,
  Loader2,
  Send,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  UserRound,
} from "lucide-react";
import { supabase } from "@/lib/supabase-browser";
import { useToast } from "@/components/Toast";
import BahceLogo, { MODUL_PALETLERI } from "@/components/BahceLogo";
import {
  acilacakKopya,
  ayniKurumGunu,
  BOS_KISISEL,
  BOS_PROFIL,
  kisiselDogrula,
  type KisiselBilgiler,
  kalanGun,
  KARIYER_ACIK,
  kaynakEtiketi,
  METINSIZ_KOSULU,
  konumdakiIller,
  okunanKararVerebilirMi,
  okunanKopyaSozSahibiMi,
  ONIZLEME_ANAHTARI,
  ISKUR_KAMU_KOSULU,
  OZEL_KAYNAK_LISTESI,
  profilBosMu,
  profilDogrula,
  duyuruGruplari,
  ekDogrula,
  kadroAyir,
  kisaBaslik,
  okunurYazim,
  sadelestir,
  sehirleriDogrula,
  takipGerekli,
  taramaDustuMu,
  tarihMetni,
  type BasvuruDurumu,
  type DuyuruBilgisi,
  type GeriBildirim,
  type KariyerProfili,
  type Karar,
  type Risk,
} from "@/lib/kariyer";

// İki ekran: Profil ve Eşleşmeler. Ablam çoğunlukla ikincisine gelecek;
// birincisi kurulumda ve ara sıra düzeltmede kullanılır.

type Sekme = "eslesmeler" | "tumu" | "basvurular" | "profil";

/** Embedded ad row -> Eslesme["ilan"]; a removed ad keeps its record but loses its dead link */
function ilanNormalle(ham: unknown): Eslesme["ilan"] {
  const ilan = (Array.isArray(ham) ? ham[0] : ham) as Eslesme["ilan"];
  return ilan?.kaldirildi ? { ...ilan, url: null } : ilan;
}

/** "23 Ara" for a deadline day ("8 Ara 2028" outside this year); date-only values are read as that calendar day */
const kisaGun = (gun: string) =>
  new Date(`${gun.slice(0, 10)}T12:00:00Z`).toLocaleDateString("tr-TR", {
    day: "numeric",
    month: "short",
    ...(gun.slice(0, 4) !== String(new Date().getFullYear()) ? { year: "numeric" as const } : {}),
    timeZone: "UTC",
  });

interface Eslesme {
  ilan_id: string;
  puan: number;
  gerekce: string | null;
  uyusan: string[];
  uyusmayan: string[];
  karar: Karar;
  geri_bildirim: GeriBildirim | null;
  geri_bildirim_notu: string | null;
  /** İlan güvenilirliği: kritik/orta bayrak ve kısa sebepleri (eski satırlarda boş) */
  risk: Risk | null;
  uyarilar: string[];
  /** Başvuru takibi — ablam işaretler */
  basvuru_durumu: BasvuruDurumu | null;
  basvuru_ts: string | null;
  basvuru_hatirlatma: string | null;
  degerlendirildi: string;
  ilan: {
    baslik: string;
    sirket: string | null;
    sehir: string | null;
    url: string | null;
    kaynak: string;
    son_basvuru: string | null;
    /** Set by the worker when the ad left its source (Careerjet: the link then 404s) */
    kaldirildi?: string | null;
  };
  /** Scoring measurement; `ek` holds the practical fields of prompt v2 (lib/kariyer.ts IlanEki) */
  olcum?: { ek?: unknown } | null;
  /** The same announcement on other official sites; set on the card that stands for the group */
  kopyalar?: { kaynak: string; url: string | null }[];
}

/** A stored ad of a deadline day, for the hands-off check of the cards (see gunIlanlariniGetir) */
type GunIlani = DuyuruBilgisi & { id: string };

/**
 * Every stored public ad with a deadline on these days, as the worker sees them
 * (worker/bildir.ts kopyaAdaylari): the hands-off rule (lib/kariyer.ts baskaCagriKarisabilir)
 * must see the institution's other call even when its copies are "ele", filtered, outside
 * the list's 200 rows or not scored yet. Paged; null when a page fails or the count is over
 * the cap, so the caller acts on nothing rather than on a partial list.
 */
async function gunIlanlariniGetir(gunler: string[]): Promise<GunIlani[] | null> {
  const SAYFA = 1000;
  const TAVAN = 10000;
  const satirlar: GunIlani[] = [];
  for (;;) {
    const { data, error, count } = await supabase
      .from("kariyer_ilanlar")
      .select("id, kaynak, baslik, sirket, son_basvuru", { count: "exact" })
      .in("son_basvuru", gunler)
      .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
      .neq("kaynak", "iskur")
      .order("id")
      .range(satirlar.length, satirlar.length + SAYFA - 1);
    if (error || !data || count == null || count > TAVAN) return null;
    satirlar.push(...(data as GunIlani[]));
    if (satirlar.length >= count) return satirlar;
    // Rows left between pages: the list is no longer whole
    if (!data.length) return null;
  }
}

interface ProfilSatiri {
  serbest_metin: string | null;
  profil: KariyerProfili | null;
  sehirler: string[];
  uzaktan_olur: boolean;
  bildirim_eposta: string | null;
  updated_at: string | null;
}

interface Tarama {
  kaynak: string;
  baslangic: string;
  bitis: string | null;
  bulunan: number;
  yeni: number;
  hata: string | null;
  /** Son tarama 3 saatten eski — veri gelirken hesaplanıyor (render saf kalsın) */
  sessiz: boolean;
}

/** Kaynak başına durum — şerit yalnızca son kaynağa bakıyordu, biri kırıkken diğeri sağlam görünüyordu */
interface KaynakDurumu {
  kaynak: string;
  /** Son başarılı bitiş */
  sonBasari: string | null;
  bulunan: number;
  /** En son satır hatalıysa metni */
  sonHata: string | null;
  /** Kaynağın kendi aralığına göre gecikmiş mi (İŞKUR 6 sa, Kamu İlan 3 sa, diğerleri 1 sa; +2 sa pay) */
  bayat: boolean;
}

const KAYNAK_ARALIK_SAAT: Record<string, number> = { iskur: 6, ilangov: 6, kamuilan: 3, yerelyonetim: 3, adalet: 6, osym: 6, pomem: 6, iskurkamu: 6, iskurkurumdisi: 6 };

function kaynakDurumlari(satirlar: Tarama[]): KaynakDurumu[] {
  const simdi = Date.now();
  const gruplar = new Map<string, Tarama[]>();
  for (const t of satirlar) {
    if (t.kaynak === "nabiz" || t.kaynak === "ozet") continue;
    gruplar.set(t.kaynak, [...(gruplar.get(t.kaynak) ?? []), t]);
  }
  return [...gruplar.entries()].map(([kaynak, liste]) => {
    // A finished scan with a partial-failure warning (TARAMA_UYARISI) is a successful one
    const sonBasarili = liste.find((t) => !taramaDustuMu(t.hata) && t.bitis);
    const enSon = liste[0];
    const aralik = (KAYNAK_ARALIK_SAAT[kaynak] ?? 1) + 2;
    return {
      kaynak,
      sonBasari: sonBasarili?.bitis ?? null,
      bulunan: sonBasarili?.bulunan ?? 0,
      sonHata: taramaDustuMu(enSon?.hata) ? (enSon?.hata ?? null) : null,
      bayat: !sonBasarili || simdi - new Date(sonBasarili.bitis!).getTime() > aralik * 3600_000,
    };
  });
}

const SIRA: Karar[] = ["bildir", "ozet", "listele"];
/** Verdict order of the copies of one card: "ele" last (SIRA leaves it out, indexOf gave -1, first) */
const KARAR_SIRASI: Karar[] = [...SIRA, "ele"];

// Decision tone (local redefinition): no borders, no amber; the colour only says how well it fits.
const KARAR_STIL: Record<Karar, string> = {
  bildir: "bg-[var(--accent)]/15 text-[var(--accent-light)]",
  ozet: "bg-white/[0.08] text-[var(--k-t1)]",
  listele: "bg-white/[0.05] text-[var(--k-t2)]",
  ele: "bg-white/[0.03] text-[var(--k-t3)]",
};

/** Page-only group names: plain, non-judging, same wording as the e-mail. DB values stay as they are. */
const GRUP: Record<Karar, { etiket: string; aciklama: string }> = {
  bildir: { etiket: "Sana çok uygun", aciklama: "Profilinle en çok örtüşenler; önce bunlara bak" },
  ozet: { etiket: "Bakmaya değer", aciklama: "Kısmen uyuyor, bir göz at" },
  listele: { etiket: "Daha az uygun", aciklama: "Uyumu düşük; vaktin olursa bak" },
  // Never shown as a group (the list excludes "ele"); only counted in the full list
  ele: { etiket: "Uymadı", aciklama: "" },
};

/**
 * Local soft-contrast tokens. Set on <main> and again on the portal panel,
 * which is mounted on document.body and would not inherit them otherwise.
 * Text levels are tuned for small type on the sage background: t2 stays near
 * 4.5:1 on plain sage, t3 only on darker surfaces (cards, panels) where it
 * clears 4.5:1. Softness comes from weight and size, not from low opacity.
 */
const KARIYER_TOKENLARI = {
  "--k-t1": "var(--foreground)",
  "--k-t2": "rgba(255,255,255,.90)",
  "--k-t3": "rgba(255,255,255,.78)",
  "--k-card": "rgba(0,0,0,.14)",
  "--k-card-open": "rgba(0,0,0,.20)",
  "--k-hair": "rgba(255,255,255,.07)",
  // Darker than the page so chip text keeps its contrast (a light chip washed it out)
  "--k-chip": "rgba(0,0,0,.12)",
  "--k-chip-hover": "rgba(0,0,0,.20)",
  "--k-chip-on": "rgb(var(--accent-rgb) / .18)",
} as React.CSSProperties;

/** Visible keyboard focus for every button and link */
const ODAK =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--accent-rgb)/0.7)]";

/**
 * Same focus look for text fields. Not the global .focus-ring: its unlayered
 * `outline: none` would beat these utilities.
 */
const GIRDI_ODAK =
  "transition-colors focus:border-[rgb(var(--accent-rgb)/0.5)] focus:outline focus:outline-2 focus:outline-offset-0 focus:outline-[rgb(var(--accent-rgb)/0.7)]";

/** Shared chip style: filter chips and reason chips look the same */
const cipSinifi = (aktif: boolean) =>
  `flex h-10 items-center gap-1 rounded-full px-3.5 text-[12.5px] transition-colors ${ODAK} ${
    aktif ? "bg-[var(--k-chip-on)] text-[var(--accent-light)]" : "bg-[var(--k-chip)] text-[var(--k-t2)] hover:bg-[var(--k-chip-hover)] hover:text-[var(--k-t1)]"
  }`;

/**
 * Every ad looked at so far. Old ads were cleaned out of the database, so the rows alone
 * would undercount: the scan log's total up to this moment (18.09.2026 on, digest rows
 * excluded) is the base, and the ads stored since are added to it.
 */
const BAKILAN_TABANI = { adet: 13_403, tarih: "2026-12-10T05:23:15Z" };

/** Remembered open/closed choice for the "Daha az uygun" group */
const ZAYIF_ANAHTARI = "kariyer-zayif-acik";

export default function KariyerSayfasi() {
  // Bölüm kapalıysa "yakında" ekranı. ?onizleme=1 ile gelen (geliştiren kişi)
  // görür; tercih localStorage'da kalır, sonraki girişlerde sormaz.
  const [gorunum, setGorunum] = useState<"bilinmiyor" | "yakinda" | "acik">(KARIYER_ACIK ? "acik" : "bilinmiyor");
  useEffect(() => {
    if (KARIYER_ACIK) return;
    queueMicrotask(() => {
      let onizleme = false;
      try {
        if (new URLSearchParams(window.location.search).get("onizleme") === "1") {
          localStorage.setItem(ONIZLEME_ANAHTARI, "1");
        }
        onizleme = localStorage.getItem(ONIZLEME_ANAHTARI) === "1";
      } catch {
        // gizli pencere vb. — görmesin
      }
      setGorunum(onizleme ? "acik" : "yakinda");
    });
  }, []);

  if (gorunum !== "acik") return <YakindaEkrani gizli={gorunum === "bilinmiyor"} />;
  return <KariyerUygulamasi />;
}

function YakindaEkrani({ gizli }: { gizli: boolean }) {
  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-x-hidden px-5">
      <AnaSayfaDugmesi />
      <div className={`animate-fade-in motion-reduce:animate-none flex flex-col items-center text-center transition-opacity ${gizli ? "opacity-0" : ""}`}>
        <h1 className="sr-only">Ablam Kariyer</h1>
        <BahceLogo metin="Ablam Kariyer" palet={MODUL_PALETLERI.kariyer} yukseklik={200} className="w-[min(36rem,90vw)]" />
        <span className="-mt-6 rounded-full border border-[var(--accent)]/25 bg-[var(--accent)]/10 px-3 py-1 text-[12px] font-medium text-[var(--accent-light)]/85">
          Yakında
        </span>
      </div>
    </main>
  );
}

function KariyerUygulamasi() {
  const { addToast } = useToast();
  const [sekme, setSekme] = useState<Sekme>("eslesmeler");
  const [yukleniyor, setYukleniyor] = useState(true);
  const [profilSatiri, setProfilSatiri] = useState<ProfilSatiri | null>(null);
  const [eslesmeler, setEslesmeler] = useState<Eslesme[]>([]);
  /** Open ads whose text was not read (scored from the title): never the card over a read copy */
  const [metinsizler, setMetinsizler] = useState<Set<string>>(new Set());
  /**
   * "Uymadı" copies of announcements a title-only copy in the list stands for: loaded only
   * to group with it, so the read copy's verdict speaks for the card (never listed alone)
   */
  const [eleKopyalar, setEleKopyalar] = useState<Eslesme[]>([]);
  /** Every stored ad of the days of eleKopyalar: only for the hands-off check, never shown */
  const [gunIlanlari, setGunIlanlari] = useState<GunIlani[]>([]);
  const [sonTarama, setSonTarama] = useState<Tarama | null>(null);
  const [tumu, setTumu] = useState<Eslesme[] | null>(null);
  /** Başvurulmuş ilanlar — ayrı sorgu: eşleşme listesi 200 ile sınırlı ve "ele"yi dışlıyor, başvurular hepsinden olabilir */
  const [basvurular, setBasvurular] = useState<Eslesme[] | null>(null);
  const [basvuruSayisi, setBasvuruSayisi] = useState(0);
  /** Başvuru listesinin yüklendiği an — gün hesabı render içinde Date.now() çağırmasın */
  const [basvuruZamani, setBasvuruZamani] = useState(0);
  const [toplamInceleme, setToplamInceleme] = useState<number | null>(null);
  /** All ads looked at since the start, private boards included (BAKILAN_TABANI) */
  const [toplamBakilan, setToplamBakilan] = useState<number | null>(null);
  const [kaynaklar, setKaynaklar] = useState<KaynakDurumu[]>([]);
  /** Eşleşme sorgusu düştü — boş liste "ilan yok" gibi görünmesin (inceleme bulgusu) */
  const [listeHatasi, setListeHatasi] = useState<string | null>(null);
  /** Bugünün toplamı (TR günü): kaç kaynak koştu, kaç yeni ilan geldi — şerit tek kaynağı değil günü anlatsın */
  const [bugun, setBugun] = useState<{ kaynak: number; yeni: number } | null>(null);
  /** Verinin yüklendiği an — "son 24 saat" eşiği render içinde Date.now() çağırmasın (saf kalsın) */
  const [yuklenmeZamani, setYuklenmeZamani] = useState(0);
  /**
   * Son ziyaret: tarayıcıda tutulur. Sayfa açılınca önceki değer okunur (o
   * zamandan sonra puanlanan kartlar "yeni"), şimdiki zaman yazılır. Bu
   * tarayıcıya özgü — ablamın telefonuyla bilgisayarı ayrı sayar, kabul.
   */
  const [sonZiyaret, setSonZiyaret] = useState<string | null>(null);
  const [secilenSehirler, setSecilenSehirler] = useState<string[]>([]);
  const [son24, setSon24] = useState(false);

  useEffect(() => {
    queueMicrotask(() => {
      try {
        setSonZiyaret(localStorage.getItem("kariyer-son-ziyaret"));
        localStorage.setItem("kariyer-son-ziyaret", new Date().toISOString());
        const s = localStorage.getItem("kariyer-suzgec");
        if (s) {
          const v = JSON.parse(s) as { sehirler?: string[]; son24?: boolean };
          setSecilenSehirler(Array.isArray(v.sehirler) ? v.sehirler : []);
          setSon24(!!v.son24);
        }
      } catch {
        // gizli pencere vb.
      }
    });
  }, []);

  const suzgecYaz = (sehirler: string[], s24: boolean) => {
    setSecilenSehirler(sehirler);
    setSon24(s24);
    try {
      localStorage.setItem("kariyer-suzgec", JSON.stringify({ sehirler, son24: s24 }));
    } catch {
      // yazılamazsa oturumluk kalır
    }
  };

  const getir = useCallback(async () => {
    // From yesterday (UTC): covers every deadline the list still shows, whatever the time zone
    const dun = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
    const [p, e, t, n, b, y, m] = await Promise.all([
      supabase.from("kariyer_profil").select("*").eq("id", 1).maybeSingle(),
      supabase
        .from("kariyer_eslesmeler")
        .select(
          "ilan_id, puan, gerekce, uyusan, uyusmayan, karar, geri_bildirim, geri_bildirim_notu, risk, uyarilar, basvuru_durumu, basvuru_ts, basvuru_hatirlatma, degerlendirildi, olcum, kariyer_ilanlar!inner(baslik, sirket, sehir, url, kaynak, son_basvuru, kaldirildi)"
        )
        .neq("karar", "ele")
        // Ads that left their source are hidden like an expired deadline (the row stays)
        .is("kariyer_ilanlar.kaldirildi", null)
        // Public-sector ads only (see OZEL_SEKTOR_KAYNAKLARI in lib/kariyer.ts)
        .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
        .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
        .order("degerlendirildi", { ascending: false })
        .limit(200),
      // ~3 gün: 8 kaynak × saatlik koşu. 60 satır 7 saat ediyordu; 8 saatte bir taranan
      // LinkedIn'in başarılı satırı pencereden düşüp panel "taranmadı" diyordu, günlük sayaç da eksikti
      // Scan rows of the private boards that are no longer scanned are left out, or the
      // sources panel would show them as overdue forever
      supabase
        .from("kariyer_taramalar")
        .select("*")
        .not("kaynak", "in", `(nabiz,ozet,${OZEL_KAYNAK_LISTESI.slice(1, -1)})`)
        .order("baslangic", { ascending: false })
        .limit(600),
      supabase
        .from("kariyer_eslesmeler")
        .select("ilan_id, kariyer_ilanlar!inner(kaynak)", { count: "exact", head: true })
        .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
        .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" }),
      supabase.from("kariyer_eslesmeler").select("ilan_id", { count: "exact", head: true }).not("basvuru_durumu", "is", null),
      supabase.from("kariyer_ilanlar").select("id", { count: "exact", head: true }).gt("gorulme", BAKILAN_TABANI.tarih),
      // Ids only: the texts themselves can be very long (lib/kariyer.ts METINSIZ_KOSULU)
      supabase.from("kariyer_ilanlar").select("id").gte("son_basvuru", dun).or(METINSIZ_KOSULU).limit(1000),
    ]);
    setToplamBakilan(y.count != null ? BAKILAN_TABANI.adet + y.count : null);
    setToplamInceleme(n.count ?? null);
    setBasvuruSayisi(b.count ?? 0);
    setYuklenmeZamani(Date.now());
    setKaynaklar(kaynakDurumlari((t.data ?? []) as Tarama[]));
    // TR günü: tarama satırları UTC, günü Europe/Istanbul'a göre kes
    const gunTR = (iso: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date(iso));
    const bugunTR = gunTR(new Date().toISOString());
    const bugunku = ((t.data ?? []) as Tarama[]).filter((x) => gunTR(x.baslangic) === bugunTR && !taramaDustuMu(x.hata));
    setBugun({ kaynak: new Set(bugunku.map((x) => x.kaynak)).size, yeni: bugunku.reduce((a, x) => a + (x.yeni ?? 0), 0) });
    if (p.data) {
      setProfilSatiri({ ...p.data, profil: p.data.profil ? profilDogrula(p.data.profil) : null, sehirler: p.data.sehirler ?? [] });
    }
    setListeHatasi(e.error?.message ?? null);
    const liste = (e.data ?? [])
      .map((r) => {
        const ham = r.kariyer_ilanlar as unknown;
        const ilan = ilanNormalle(ham);
        return { ...(r as Omit<Eslesme, "ilan">), ilan };
      })
      // Son başvurusu geçen ilan listede durmasın — kayıt kalır, gösterilmez
      .filter((x) => (kalanGun(x.ilan?.son_basvuru) ?? 0) >= 0);
    // A failed lookup only loses the ordering below; the list itself stands
    const metinsiz = new Set(((m.data ?? []) as { id: string }[]).map((r) => r.id));
    // The main list leaves "ele" out, so a read copy that eliminated the announcement is
    // fetched for the days of the title-only copies shown (MSB uzman erbaş, 13.12.2026)
    const gunler = [...new Set(liste.filter((x) => metinsiz.has(x.ilan_id)).map((x) => x.ilan?.son_basvuru?.slice(0, 10)).filter((g): g is string => !!g))];
    let eleler: Eslesme[] = [];
    let gunun: GunIlani[] = [];
    // An "ele" copy is used only when every stored ad of those days is known (the hands-off
    // check); otherwise none is used and the cards show as before
    const tumGun = gunler.length ? await gunIlanlariniGetir(gunler) : null;
    if (tumGun) {
      const basliktan = liste.filter((x) => metinsiz.has(x.ilan_id));
      const listede = new Set(liste.map((x) => x.ilan_id));
      // Only ads of the institution and day of a title-only copy shown can be its copies
      const adaylar = tumGun
        .filter((a) => !listede.has(a.id) && basliktan.some((x) => ayniKurumGunu(a, { kaynak: x.ilan?.kaynak ?? "", baslik: x.ilan?.baslik ?? "", sirket: x.ilan?.sirket ?? null, son_basvuru: x.ilan?.son_basvuru ?? null })))
        .map((a) => a.id);
      // Capped so the id list stays a short request; over it, no "ele" copy is used
      if (adaylar.length && adaylar.length <= 100) {
        const [{ data: ele, error: eleHatasi }, ms] = await Promise.all([
          supabase
            .from("kariyer_eslesmeler")
            .select(
              "ilan_id, puan, gerekce, uyusan, uyusmayan, karar, geri_bildirim, geri_bildirim_notu, risk, uyarilar, basvuru_durumu, basvuru_ts, basvuru_hatirlatma, degerlendirildi, olcum, kariyer_ilanlar!inner(baslik, sirket, sehir, url, kaynak, son_basvuru, kaldirildi)"
            )
            .eq("karar", "ele")
            .in("ilan_id", adaylar)
            .is("kariyer_ilanlar.kaldirildi", null)
            .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
            .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" }),
          // Which of them were scored from the title, asked of these ids alone: the
          // list-wide lookup above is capped and a title-only copy must never pass as read
          supabase.from("kariyer_ilanlar").select("id").in("id", adaylar).or(METINSIZ_KOSULU),
        ]);
        if (!eleHatasi && !ms.error) {
          const basliktanAday = new Set(((ms.data ?? []) as { id: string }[]).map((r) => r.id));
          eleler = (ele ?? [])
            .map((r) => ({ ...(r as Omit<Eslesme, "ilan">), ilan: ilanNormalle(r.kariyer_ilanlar as unknown) }))
            // Only a verdict on the text itself may speak: not a title-rule or filter row
            // (lib/kariyer.ts okunanKararVerebilirMi), and not a copy scored from its title.
            // The others still count for the hands-off check, through gunun.
            .filter((x) => okunanKararVerebilirMi({ gerekce: x.gerekce, kaynak: x.ilan?.kaynak ?? "", baslik: x.ilan?.baslik ?? "" }) && !basliktanAday.has(x.ilan_id));
          // Only the days of these copies matter to the check (every rule needs the same day)
          const eleGunleri = new Set(eleler.map((x) => x.ilan?.son_basvuru?.slice(0, 10)));
          gunun = tumGun.filter((a) => eleGunleri.has(a.son_basvuru?.slice(0, 10)));
        }
      }
    }
    // Set together, so a title-only card is never drawn before its read copy arrives
    setEslesmeler(liste);
    setMetinsizler(metinsiz);
    setEleKopyalar(eleler);
    setGunIlanlari(gunun);
    const son = t.data?.[0];
    setSonTarama(son ? { ...son, sessiz: Date.now() - new Date(son.baslangic).getTime() > 3 * 3600_000 } : null);
    setYukleniyor(false);
  }, []);

  useEffect(() => {
    // Mikro göreve erteleme: setState efektin eş-zamanlı gövdesinde çağrılmıyor,
    // veri geldikten sonra çağrılıyor. Diğer sayfalardaki doğrudan çağrı lint'te
    // hata veriyor; burada tekrarlamıyoruz.
    queueMicrotask(getir);
  }, [getir]);

  /** "Tümü" sekmesi: elenenler ve süresi geçenler dahil son 300 değerlendirme */
  const tumunuGetir = useCallback(async () => {
    const { data } = await supabase
      .from("kariyer_eslesmeler")
      .select(
        "ilan_id, puan, gerekce, uyusan, uyusmayan, karar, geri_bildirim, geri_bildirim_notu, risk, uyarilar, basvuru_durumu, basvuru_ts, basvuru_hatirlatma, degerlendirildi, olcum, kariyer_ilanlar!inner(baslik, sirket, sehir, url, kaynak, son_basvuru, kaldirildi)"
      )
      .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
      .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
      .order("degerlendirildi", { ascending: false })
      .limit(300);
    setTumu(
      (data ?? []).map((r) => {
        const ham = r.kariyer_ilanlar as unknown;
        const ilan = ilanNormalle(ham);
        return { ...(r as Omit<Eslesme, "ilan">), ilan };
      })
    );
  }, []);

  const basvurulariGetir = useCallback(async () => {
    const { data } = await supabase
      .from("kariyer_eslesmeler")
      .select(
        "ilan_id, puan, gerekce, uyusan, uyusmayan, karar, geri_bildirim, geri_bildirim_notu, risk, uyarilar, basvuru_durumu, basvuru_ts, basvuru_hatirlatma, degerlendirildi, olcum, kariyer_ilanlar(baslik, sirket, sehir, url, kaynak, son_basvuru, kaldirildi)"
      )
      .not("basvuru_durumu", "is", null)
      .order("basvuru_guncelleme", { ascending: false })
      .limit(200);
    setBasvuruZamani(Date.now());
    setBasvurular(
      (data ?? []).map((r) => {
        const ham = r.kariyer_ilanlar as unknown;
        const ilan = ilanNormalle(ham);
        return { ...(r as Omit<Eslesme, "ilan">), ilan };
      })
    );
  }, []);

  // Sekme her açılışta tazelenir — eşleşmelerde verilen geri bildirim burada da görünsün
  useEffect(() => {
    if (sekme === "tumu") queueMicrotask(tumunuGetir);
    if (sekme === "basvurular") queueMicrotask(basvurulariGetir);
  }, [sekme, tumunuGetir, basvurulariGetir]);

  // Profil boşsa ablam eşleşme ekranında boş bir listeyle karşılaşmasın:
  // sekme state'e yazılmıyor, TÜRETİLİYOR. Profil dolunca kendiliğinden açılır.
  const profilBos = !yukleniyor && profilBosMu(profilSatiri?.profil);
  const etkinSekme: Sekme = profilBos ? "profil" : sekme;

  /**
   * Şehir süzgeci: ilanın konumunda tanınan il varsa ona göre; il tanınmıyorsa
   * ("Sincan", "Türkiye") gizlenmez — sert filtredeki ilkeyle aynı, süzgeç
   * belirsiz olanı saklamasın.
   */
  const suzulmus = useMemo(() => {
    const istenen = secilenSehirler.map(sadelestir);
    const esik = yuklenmeZamani - 24 * 3600_000;
    return eslesmeler.filter((e) => {
      if (son24 && new Date(e.degerlendirildi).getTime() < esik) return false;
      if (!istenen.length) return true;
      const iller = konumdakiIller(e.ilan?.sehir ?? "");
      return !iller.length || iller.some((il) => istenen.includes(il));
    });
  }, [eslesmeler, secilenSehirler, son24, yuklenmeZamani]);

  const eleIdleri = useMemo(() => new Set(eleKopyalar.map((e) => e.ilan_id)), [eleKopyalar]);

  const gruplar = useMemo(() => {
    const g: Record<Karar, Eslesme[]> = { bildir: [], ozet: [], listele: [], ele: [] };
    // Copies of one announcement from several official sites become one card
    // (lib/kariyer.ts duyuruGruplari). The card is the copy she marked applied or liked,
    // else a copy whose text was read, else the best-rated one; a copy she called "not for
    // me" stands for the group only when every copy was. A title-only copy never speaks
    // over a read one: when the read copy eliminated the announcement (eleKopyalar), the
    // card goes with it to "ele", which this list does not show. That happens only when the
    // grouping is unambiguous (lib/kariyer.ts okunanKopyaSozSahibiMi); otherwise the "ele"
    // copy is left out and the card shows as before. The others are linked from the card,
    // none is lost.
    const oncelik = (e: Eslesme) => [
      e.basvuru_durumu ? 0 : 1,
      e.geri_bildirim === "ilgilenmedim" ? 2 : e.geri_bildirim ? 0 : 1,
      metinsizler.has(e.ilan_id) ? 1 : 0,
      KARAR_SIRASI.indexOf(e.karar),
      -e.puan,
    ];
    const once = (a: Eslesme, b: Eslesme) => {
      const x = oncelik(a);
      const y = oncelik(b);
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
      return 0;
    };
    const bilgi = (e: Eslesme) => ({
      kaynak: e.ilan?.kaynak ?? "",
      baslik: e.ilan?.baslik ?? "",
      sirket: e.ilan?.sirket ?? null,
      son_basvuru: e.ilan?.son_basvuru ?? null,
    });
    const eleMi = (e: Eslesme) => eleIdleri.has(e.ilan_id);
    // Whether an "ele" copy may speak for a card is judged on the whole list plus every
    // stored ad of those days (gunIlanlari: "ele", filtered, older or unscored copies too),
    // before the city and 24-hour filters, so nothing hidden from the list can lift the
    // hands-off rule. Kept per "ele" copy: the ids of the other members of its group.
    const eleGrubu = new Map<string, Set<string>>();
    const ogeler = new Map<string, DuyuruBilgisi>();
    for (const e of [...eslesmeler, ...eleKopyalar]) ogeler.set(e.ilan_id, bilgi(e));
    for (const a of gunIlanlari) if (!ogeler.has(a.id)) ogeler.set(a.id, a);
    const listede = new Set(eslesmeler.map((e) => e.ilan_id));
    const ogeBilgisi = (id: string) => ogeler.get(id)!;
    const tumGruplar = duyuruGruplari([...ogeler.keys()], ogeBilgisi);
    for (const grup of tumGruplar) {
      const eleler = grup.filter((id) => eleIdleri.has(id));
      const metinsizKopyalar = grup.filter((id) => listede.has(id) && metinsizler.has(id));
      if (!okunanKopyaSozSahibiMi(tumGruplar, grup, eleler, metinsizKopyalar, ogeBilgisi)) continue;
      const uyeler = new Set(grup.filter((id) => !eleIdleri.has(id)));
      for (const id of eleler) eleGrubu.set(id, uyeler);
    }
    // The "ele" copies go last: they only join groups, the list's own grouping comes first
    const kartlar = duyuruGruplari([...suzulmus, ...eleKopyalar.filter((e) => eleGrubu.has(e.ilan_id))], bilgi)
      .map((grup) => {
        const gorunen = grup.filter((x) => !eleMi(x));
        // An "ele" copy stays only beside a title-only copy, and only in the group it was
        // judged in (the filtered list may group differently)
        const gecerli = gorunen.some((x) => metinsizler.has(x.ilan_id));
        return grup.filter((x) => !eleMi(x) || (gecerli && gorunen.every((u) => eleGrubu.get(x.ilan_id)?.has(u.ilan_id))));
      })
      // A group of "ele" copies alone was never a card of this list
      .filter((grup) => grup.some((x) => !eleMi(x)))
      .map((grup) => {
        const [ana, ...diger] = [...grup].sort(once);
        if (!diger.length) return ana;
        // The best-rated copy speaks for the group, but the links open the site that serves
        // her best; an "ele" copy is never one of them (its card is hidden anyway when it leads)
        const baglanti = grup.filter((x) => !eleMi(x));
        const acilan = acilacakKopya(baglanti.map((x) => x.ilan)) ?? ana.ilan;
        return {
          ...ana,
          ilan: { ...ana.ilan, kaynak: acilan.kaynak, url: acilan.url },
          kopyalar: baglanti.filter((x) => x.ilan !== acilan).map((x) => ({ kaynak: x.ilan.kaynak, url: x.ilan.url })),
        };
      });
    for (const e of kartlar) g[e.karar]?.push(e);
    // Inside each group: deadline within three days first (a 60 closing tomorrow must not
    // sit under a 70 with three weeks left), then by score
    const acil = (e: Eslesme) => {
      const k = kalanGun(e.ilan?.son_basvuru);
      return k !== null && k >= 0 && k <= 3 ? 0 : 1;
    };
    for (const k of SIRA) g[k].sort((a, b) => acil(a) - acil(b) || b.puan - a.puan);
    return g;
  }, [suzulmus, eslesmeler, eleKopyalar, gunIlanlari, eleIdleri, metinsizler]);

  const ziyarettenBeriYeni = useMemo(
    () => (sonZiyaret ? eslesmeler.filter((e) => e.degerlendirildi > sonZiyaret).length : 0),
    [eslesmeler, sonZiyaret]
  );

  /**
   * gb = null: geri al. Not yalnızca "ilgilenmedim"de anlamlı; kartın içindeki
   * panelden geliyor (sebep çipleri + serbest metin). Sebep modele olumsuz
   * örnek olarak gidiyor — tek kelime bile puanlamayı keskinleştiriyor.
   */
  const geriBildir = async (e: Eslesme, gb: GeriBildirim | null, not: string | null = null) => {
    const yeni = gb;
    setEslesmeler((l) =>
      l.map((x) => (x.ilan_id === e.ilan_id ? { ...x, geri_bildirim: yeni, geri_bildirim_notu: yeni === "ilgilenmedim" ? not : null } : x))
    );
    const { error } = await supabase
      .from("kariyer_eslesmeler")
      .update({
        geri_bildirim: yeni,
        geri_bildirim_notu: yeni === "ilgilenmedim" ? not : null,
        geri_bildirim_ts: yeni ? new Date().toISOString() : null,
      })
      .eq("ilan_id", e.ilan_id);
    if (error) {
      // Raw message goes to the console for the developer; the toast stays plain
      console.error(error);
      addToast("Kaydedilemedi, tekrar dene.", "error");
      getir();
    }
  };

  /**
   * Başvurdum işareti: tek bit. Ablam yalnızca "buna başvurdum"u bilsin yeter;
   * görüşme/sonuç aşamaları istenmedi (kullanıcı kararı, 20.09.2026). Kolon
   * "basvurdu" değerini taşıyor, ileride aşama eklenirse şema hazır.
   */
  const basvuruDegistir = async (e: Eslesme, basvurdu: boolean) => {
    const simdi = new Date().toISOString();
    const durum: BasvuruDurumu | null = basvurdu ? "basvurdu" : null;
    const yama = {
      basvuru_durumu: durum,
      basvuru_ts: basvurdu ? e.basvuru_ts ?? simdi : null,
      basvuru_guncelleme: basvurdu ? simdi : null,
      // Başvurdum = ilgilendim; olumsuz örnek olmasın, yeniden puanlamada dokunulmasın
      ...(basvurdu ? { geri_bildirim: "ilgilendim" as GeriBildirim, geri_bildirim_notu: null, geri_bildirim_ts: simdi } : {}),
    };
    const uygula = (l: Eslesme[]) => l.map((x) => (x.ilan_id === e.ilan_id ? { ...x, ...yama } : x));
    setEslesmeler(uygula);
    // Başvurularım listesi yalnızca işaretlileri taşır: geri alınan satır anında düşer.
    // Re-marking a row that already left the list (undo on that screen) puts it back.
    setBasvurular((l) =>
      l ? (basvurdu && !l.some((x) => x.ilan_id === e.ilan_id) ? [...l, { ...e, ...yama }] : uygula(l).filter((x) => x.basvuru_durumu)) : l
    );
    setBasvuruSayisi((n) => n + (basvurdu && !e.basvuru_durumu ? 1 : !basvurdu && e.basvuru_durumu ? -1 : 0));
    const { error } = await supabase.from("kariyer_eslesmeler").update(yama).eq("ilan_id", e.ilan_id);
    if (error) {
      console.error(error);
      addToast("Kaydedilemedi, tekrar dene.", "error");
      getir();
      basvurulariGetir();
    }
  };

  // Başvurularım is its own tab now; the full list ("tumu") still belongs to İlanlar
  const vurguSekme: Sekme = etkinSekme === "tumu" ? "eslesmeler" : etkinSekme;

  return (
    <main className="relative min-h-screen overflow-x-hidden" style={KARIYER_TOKENLARI}>
      <div
        className="pointer-events-none fixed inset-0"
        style={{
          background: [
            "radial-gradient(ellipse 80% 50% at 50% 0%, rgb(var(--accent-rgb) / 0.07) 0%, transparent 60%)",
            "linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.15) 100%)",
          ].join(", "),
        }}
      />

      <AnaSayfaDugmesi />

      <div className="relative z-10 mx-auto w-full max-w-2xl px-4 pb-24 pt-16 sm:pt-28">
        <div className="mb-2 flex flex-col items-center text-center">
          {/* Bahçe logosu (components/BahceLogo): yazı açılışta kendiliğinden yazılır,
              harflerden güller açar. Başlığın kendisi ekran okuyucu için duruyor. */}
          <h1 className="sr-only">Ablam Kariyer</h1>
          <BahceLogo metin="Ablam Kariyer" palet={MODUL_PALETLERI.kariyer} yukseklik={200} className="-mt-10 w-full max-w-xl sm:-mt-16" />
        </div>

        {/* Tabs. The middle column is a little wider so "Başvurularım" + badge fits at 320-375 px. */}
        <nav aria-label="Bölümler" className="glass mb-4 grid grid-cols-[1fr_1.35fr_1fr] gap-1 rounded-2xl p-1 ring-1 ring-[var(--k-hair)]">
          {(
            [
              ["eslesmeler", "İlanlar", Briefcase],
              ["basvurular", "Başvurularım", Send],
              ["profil", "Profilim", UserRound],
            ] as const
          ).map(([ad, etiket, Ikon]) => {
            const aktif = vurguSekme === ad;
            const kapali = profilBos && ad !== "profil";
            return (
              <button
                key={ad}
                type="button"
                onClick={() => {
                  // A closed tab must not change hidden state (it would open after saving); say why instead
                  if (kapali) {
                    addToast("Önce profilini kaydet; ilanlar sonra burada görünür.", "info");
                    return;
                  }
                  setSekme(ad);
                }}
                aria-current={aktif ? "page" : undefined}
                aria-disabled={kapali ? "true" : undefined}
                aria-describedby={kapali ? "kariyer-kapali-ipucu" : undefined}
                className={`flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl px-1 text-[13.5px] font-medium transition-colors ${ODAK} ${
                  aktif ? "bg-[var(--accent)]/14 text-[var(--accent-light)]" : "text-[var(--k-t2)] hover:text-[var(--k-t1)]"
                } ${kapali ? "opacity-50" : ""}`}
              >
                <Ikon size={15} className="hidden flex-shrink-0 sm:inline" aria-hidden />
                <span className="truncate">{etiket}</span>
                {ad === "basvurular" && basvuruSayisi > 0 && (
                  <span className="grid h-[18px] min-w-[18px] flex-shrink-0 place-items-center rounded-full bg-white/[0.12] px-1 text-[11px] tabular-nums">
                    {basvuruSayisi}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* KPSS preference guide lives on its own page; a full-width row under the tabs so it is seen from every tab */}
        <Link
          href="/kariyer/tercih"
          className={`glass group mb-4 flex items-center gap-3 rounded-2xl px-4 py-3 ring-1 ring-[var(--k-hair)] transition-colors hover:bg-white/[0.04] ${ODAK}`}
        >
          <span className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-full bg-[var(--accent)]/14 text-[var(--accent-light)]">
            <ListChecks size={17} aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium leading-5 text-[var(--k-t1)]">KPSS Tercih Rehberi</span>
            <span className="block text-[12.5px] leading-[18px] text-[var(--k-t2)]">Tercih kılavuzundaki kadrolardan sana açık olanlar</span>
          </span>
          <ChevronRight size={16} aria-hidden className="flex-shrink-0 text-[var(--k-t2)] transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
        </Link>

        {profilBos && (
          <p id="kariyer-kapali-ipucu" className="-mt-1 mb-3 text-center text-[12.5px] leading-[18px] text-[var(--k-t2)]">
            İlanlar ve Başvurularım, profilini kaydedince açılır.
          </p>
        )}

        {yukleniyor ? (
          <IlanIskeleti />
        ) : etkinSekme === "tumu" ? (
          <TumuEkrani liste={tumu} onGeri={() => setSekme("eslesmeler")} />
        ) : etkinSekme === "basvurular" ? (
          <BasvurularEkrani
            liste={basvurular}
            simdi={basvuruZamani}
            onGeriAl={(e) => basvuruDegistir(e, false)}
            onYenidenEkle={(e) => basvuruDegistir(e, true)}
          />
        ) : etkinSekme === "profil" ? (
          <ProfilEkrani key={profilSatiri?.updated_at ?? "yok"} satir={profilSatiri} onKaydedildi={getir} />
        ) : (
          <EslesmeEkrani
            gruplar={gruplar}
            sonTarama={sonTarama}
            profilBos={profilBos}
            onGeriBildir={geriBildir}
            onBasvuru={basvuruDegistir}
            onProfileGit={() => setSekme("profil")}
            onTumuGit={() => setSekme("tumu")}
            toplamInceleme={toplamInceleme}
            toplamBakilan={toplamBakilan}
            kaynaklar={kaynaklar}
            listeHatasi={listeHatasi}
            bugun={bugun}
            sonZiyaret={sonZiyaret}
            ziyarettenBeriYeni={ziyarettenBeriYeni}
            sehirSecenekleri={profilSatiri?.sehirler ?? []}
            secilenSehirler={secilenSehirler}
            son24={son24}
            onSuzgec={suzgecYaz}
          />
        )}
      </div>
    </main>
  );
}

/** Home link: a 40 px round icon on phones (absolute, so it never floats over cards), labelled and fixed from sm up */
function AnaSayfaDugmesi() {
  return (
    <Link
      href="/"
      aria-label="Ana sayfa"
      className={`glass absolute top-4 left-4 z-20 flex h-10 w-10 items-center justify-center gap-2 rounded-full border border-[var(--border)] text-[13px] text-[var(--k-t2)] transition-colors duration-200 hover:border-[var(--border-hover)] hover:text-[var(--k-t1)] sm:fixed sm:top-6 sm:left-7 sm:h-auto sm:w-auto sm:rounded-xl sm:px-3 sm:py-2 ${ODAK}`}
    >
      <ArrowLeft size={16} aria-hidden />
      <span className="hidden sm:inline">Ana sayfa</span>
    </Link>
  );
}

/** First-load placeholder: summary bar + four card shapes instead of a spinner */
function IlanIskeleti() {
  return (
    <div aria-busy="true" className="space-y-2">
      <span className="sr-only">Yükleniyor</span>
      <div className="mb-3 h-11 rounded-2xl bg-white/[0.05] motion-safe:animate-pulse" />
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex h-[140px] flex-col rounded-2xl bg-white/[0.05] p-3 motion-safe:animate-pulse">
          <div className="h-3.5 w-[70%] rounded-full bg-white/[0.07]" />
          <div className="mt-2 h-2.5 w-[45%] rounded-full bg-white/[0.07]" />
          <div className="mt-auto h-11 w-full rounded-xl bg-white/[0.07]" />
        </div>
      ))}
    </div>
  );
}

/** Row placeholder for the list screens */
function SatirIskeleti({ adet }: { adet: number }) {
  return (
    <div aria-busy="true" className="space-y-2">
      <span className="sr-only">Yükleniyor</span>
      {Array.from({ length: adet }, (_, i) => (
        <div key={i} className="h-14 rounded-2xl bg-white/[0.05] motion-safe:animate-pulse" />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- tümü

/**
 * İncelenen her ilan, kararı ne olursa olsun: "sistem neyi gördü, neden
 * elendi" sorusunun cevabı. Eşleşmeler sekmesinden farklı olarak elenenler ve
 * süresi geçenler de burada; kartlar değil satırlar — 300 kayıt okunabilsin.
 */
function TumuEkrani({ liste, onGeri }: { liste: Eslesme[] | null; onGeri: () => void }) {
  const geri = (
    <button
      type="button"
      onClick={onGeri}
      className={`-ml-2 mb-2 flex h-10 items-center gap-1.5 rounded-xl px-2 text-[13px] text-[var(--k-t2)] transition-colors hover:bg-[var(--k-chip)] hover:text-[var(--k-t1)] ${ODAK}`}
    >
      <ArrowLeft size={14} aria-hidden /> İlanlara dön
    </button>
  );
  if (liste === null) {
    return (
      <div>
        {geri}
        <SatirIskeleti adet={6} />
      </div>
    );
  }
  if (!liste.length) {
    return (
      <div>
        {geri}
        <div className="rounded-2xl p-6 text-center text-[13.5px] text-[var(--k-t2)] ring-1 ring-[var(--k-hair)]">Henüz incelenen ilan yok.</div>
      </div>
    );
  }
  const sayim = liste.reduce<Record<string, number>>((t, e) => ({ ...t, [e.karar]: (t[e.karar] ?? 0) + 1 }), {});
  return (
    <div className="animate-fade-in motion-reduce:animate-none">
      {geri}
      <p className="mb-3 text-[12.5px] leading-[18px] text-[var(--k-t2)]">
        Sistemin baktığı son {liste.length} ilan · {SIRA.map((k) => `${sayim[k] ?? 0} ${GRUP[k].etiket.toLocaleLowerCase("tr")}`).join(" · ")} ·{" "}
        {sayim.ele ?? 0} uymadı
        <span className="mt-0.5 block">
          Uymayanlar profilinle örtüşmediği için İlanlar listesinde gösterilmiyor. Soldaki sayı 100 üzerinden uyum.
        </span>
      </p>
      <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl bg-[var(--k-card)] ring-1 ring-[var(--k-hair)]">
        {liste.map((e) => {
          const gecti = (kalanGun(e.ilan?.son_basvuru) ?? 0) < 0;
          const kalkti = !!e.ilan?.kaldirildi;
          const elendi = e.karar === "ele";
          return (
            <div key={e.ilan_id} className="flex items-start gap-3 px-3.5 py-2.5">
              <span className={`mt-0.5 w-9 flex-shrink-0 rounded-md px-1.5 py-0.5 text-center text-[11.5px] font-medium tabular-nums ${KARAR_STIL[e.karar]}`}>
                <span aria-hidden>{e.puan}</span>
                <span className="sr-only">Uyum {e.puan}/100</span>
              </span>
              <div className="min-w-0 flex-1">
                <p className={`text-[13.5px] ${elendi || gecti || kalkti ? "text-[var(--k-t3)]" : "text-[var(--k-t1)]"}`}>
                  {e.ilan?.url ? (
                    <a href={e.ilan.url} target="_blank" rel="noopener noreferrer" className={`block truncate rounded-sm hover:text-[var(--accent-light)] ${ODAK}`}>
                      {e.ilan.baslik}
                      <span className="sr-only"> (yeni sekmede açılır)</span>
                    </a>
                  ) : (
                    <span className="block truncate">{e.ilan?.baslik}</span>
                  )}
                </p>
                <p className="truncate text-[12px] text-[var(--k-t3)]">
                  {[e.ilan?.sirket, e.ilan?.sehir, kaynakEtiketi(e.ilan?.kaynak ?? ""), tarihMetni(e.degerlendirildi)].filter(Boolean).join(" · ")}
                  {elendi && " · uymadı"}
                  {gecti && " · süresi geçti"}
                  {kalkti && " · ilan kaldırıldı"}
                  {e.basvuru_durumu ? " · başvurdun" : e.geri_bildirim && ` · ${e.geri_bildirim === "ilgilendim" ? "ilgini çekti" : "uymaz dedin"}`}
                  {e.risk && (
                    <span className="text-rose-200/80">
                      {" · "}
                      <TriangleAlert size={11} className="-mt-0.5 inline" aria-hidden /> {e.uyarilar?.join(", ") || "şüpheli ilan"}
                    </span>
                  )}
                </p>
                {e.gerekce && (
                  <p className="mt-0.5 truncate text-[12px] text-[var(--k-t2)]" title={e.gerekce}>
                    {e.gerekce}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- kaynak paneli

/**
 * "N kaynak çalışıyor" hapı ve açılır paneli. Panel createPortal ile
 * document.body'ye takılıyor, Notepad'deki menüler gibi (components/Toolbar.tsx):
 * sayfa ağacının içinde kalınca animate-fade-in atasının kalıcı transform'u
 * yüzünden Chromium backdrop-filter'ı uygulamıyor, cam düz yarı saydam kalıyordu.
 */
function KaynakPaneli({ kaynaklar, sorunlu }: { kaynaklar: KaynakDurumu[]; sorunlu: number }) {
  const [acik, setAcik] = useState(false);
  const [konum, setKonum] = useState<{ top: number; left: number } | null>(null);
  const dugme = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const ac = () => {
    const r = dugme.current?.getBoundingClientRect();
    if (r) {
      // Keep the centred panel inside the viewport with an 8 px margin (trigger sits at the right edge)
      const w = Math.min(0.92 * window.innerWidth, 352);
      const orta = r.left + r.width / 2;
      setKonum({ top: r.bottom + 8, left: Math.min(Math.max(orta, 8 + w / 2), window.innerWidth - 8 - w / 2) });
    }
    setAcik((a) => !a);
  };

  // Close on an outside press, on Escape (focus back to the trigger) and when the page scrolls.
  // Presses and scrolling inside the panel itself keep it open.
  useEffect(() => {
    if (!acik) return;
    panel.current?.focus();
    const kapat = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape") return;
        setAcik(false);
        dugme.current?.focus();
        return;
      }
      const hedef = e.target as Node;
      if (dugme.current?.contains(hedef) || panel.current?.contains(hedef)) return;
      setAcik(false);
    };
    document.addEventListener("mousedown", kapat);
    document.addEventListener("keydown", kapat);
    window.addEventListener("scroll", kapat, true);
    return () => {
      document.removeEventListener("mousedown", kapat);
      document.removeEventListener("keydown", kapat);
      window.removeEventListener("scroll", kapat, true);
    };
  }, [acik]);

  const etiket = sorunlu === 0 ? "Siteler" : sorunlu < kaynaklar.length ? `${sorunlu} site gecikti` : "Siteler gecikti";

  return (
    <>
      <button
        ref={dugme}
        type="button"
        onClick={ac}
        aria-expanded={acik}
        aria-controls={acik ? panelId : undefined}
        title="Hangi sitelere bakıldığını göster"
        className={`flex h-10 flex-shrink-0 items-center gap-1.5 rounded-full bg-[var(--k-chip)] px-3 text-[12.5px] text-[var(--k-t2)] transition-colors hover:bg-[var(--k-chip-hover)] hover:text-[var(--k-t1)] ${ODAK}`}
      >
        <span aria-hidden className={`h-2 w-2 flex-shrink-0 rounded-full ${sorunlu === 0 ? "bg-emerald-300/80" : "bg-amber-300"}`} />
        {etiket}
      </button>
      {acik &&
        konum &&
        createPortal(
          <div
            ref={panel}
            id={panelId}
            role="dialog"
            aria-label="Site durumu"
            tabIndex={-1}
            style={{ ...KARIYER_TOKENLARI, top: konum.top, left: konum.left, maxHeight: `calc(100dvh - ${konum.top}px - 16px)` }}
            className="animate-fade-in-scale fixed z-[var(--z-panel)] w-[min(92vw,22rem)] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-2xl glass-strong shadow-xl shadow-black/30 outline-none ring-1 ring-[var(--k-hair)] motion-reduce:animate-none"
          >
            <p className="px-3.5 pb-1 pt-3 text-[11.5px] text-[var(--k-t3)]">Bu liste bilgi içindir; bir şey yapman gerekmez.</p>
            <div className="divide-y divide-white/[0.06]">
              {kaynaklar.map((k) => (
                <div key={k.kaynak} className="flex items-start gap-2.5 px-3.5 py-2.5 text-left">
                  <span
                    aria-hidden
                    className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${k.sonHata ? "bg-rose-300/80" : k.bayat ? "bg-amber-300" : "bg-emerald-300/80"}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] text-[var(--k-t1)]">
                      {kaynakEtiketi(k.kaynak)}
                      <span className="text-[var(--k-t3)]"> · {k.sonBasari ? `${tarihMetni(k.sonBasari)}, ${k.bulunan} ilan` : "henüz ilan alınamadı"}</span>
                    </p>
                    {k.sonHata && (
                      // Raw error only as a tooltip, for the developer
                      <p className="mt-0.5 text-[12px] text-rose-100/90" title={k.sonHata}>
                        Son denemede açılamadı
                      </p>
                    )}
                    {!k.sonHata && k.bayat && <p className="mt-0.5 text-[12px] text-amber-200">Bir süredir bakılamadı</p>}
                  </div>
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

// ---------------------------------------------------------------- eşleşmeler

function EslesmeEkrani({
  gruplar,
  sonTarama,
  profilBos,
  onGeriBildir,
  onBasvuru,
  onProfileGit,
  onTumuGit,
  toplamInceleme,
  toplamBakilan,
  kaynaklar,
  listeHatasi,
  bugun,
  sonZiyaret,
  ziyarettenBeriYeni,
  sehirSecenekleri,
  secilenSehirler,
  son24,
  onSuzgec,
}: {
  gruplar: Record<Karar, Eslesme[]>;
  sonTarama: Tarama | null;
  profilBos: boolean;
  onGeriBildir: (e: Eslesme, gb: GeriBildirim | null, not?: string | null) => void;
  onBasvuru: (e: Eslesme, basvurdu: boolean) => void;
  onProfileGit: () => void;
  onTumuGit: () => void;
  toplamInceleme: number | null;
  toplamBakilan: number | null;
  kaynaklar: KaynakDurumu[];
  listeHatasi: string | null;
  bugun: { kaynak: number; yeni: number } | null;
  sonZiyaret: string | null;
  ziyarettenBeriYeni: number;
  sehirSecenekleri: string[];
  secilenSehirler: string[];
  son24: boolean;
  onSuzgec: (sehirler: string[], son24: boolean) => void;
}) {
  const toplam = SIRA.reduce((n, k) => n + gruplar[k].length, 0);
  // One failed attempt is not a delay: government servers hiccup and the next hourly run retries.
  // A site counts only once it is past its own interval (bayat); the panel still lists the failure.
  const sorunlu = kaynaklar.filter((k) => k.bayat);
  const sonKontrol = kaynaklar.reduce<string | null>((s, k) => (k.sonBasari && (!s || k.sonBasari > s) ? k.sonBasari : s), null);
  const suzgecAcik = secilenSehirler.length > 0 || son24;
  const sehirDegistir = (sehir: string) =>
    onSuzgec(secilenSehirler.includes(sehir) ? secilenSehirler.filter((x) => x !== sehir) : [...secilenSehirler, sehir], son24);

  // "Daha az uygun" fold: open when the two upper groups are empty, else the remembered choice, else closed.
  // null = no toggle in this visit yet, follow the default.
  const [zayifSecim, setZayifSecim] = useState<boolean | null>(null);
  const [zayifKayitli, setZayifKayitli] = useState(false);
  useEffect(() => {
    queueMicrotask(() => {
      try {
        setZayifKayitli(localStorage.getItem(ZAYIF_ANAHTARI) === "1");
      } catch {
        // storage blocked: stay closed
      }
    });
  }, []);
  const ustBos = gruplar.bildir.length === 0 && gruplar.ozet.length === 0;
  const zayifAcik = zayifSecim ?? (ustBos || zayifKayitli);
  const zayifDegistir = () => {
    const yeni = !zayifAcik;
    setZayifSecim(yeni);
    try {
      localStorage.setItem(ZAYIF_ANAHTARI, yeni ? "1" : "0");
    } catch {
      // not remembered, fine
    }
  };

  const tetik = !profilBos && kaynaklar.length > 0 ? <KaynakPaneli kaynaklar={kaynaklar} sorunlu={sorunlu.length} /> : null;
  const sessiz = !!sonTarama?.sessiz;
  // The warning box replaces the summary, so it needs every site to be failing, not just the last one tried
  const aksadi = !sessiz && kaynaklar.length > 0 && kaynaklar.every((k) => k.bayat || k.sonHata);

  return (
    <div className="animate-fade-in motion-reduce:animate-none">
      {/* Summary row: what is new since the last visit, when the system last looked. Silent/error turns it into a soft box. */}
      {sonTarama && (sessiz || aksadi) ? (
        <div className={`mb-3 flex items-center gap-3 rounded-2xl p-3 ${sessiz ? "bg-rose-300/[0.10] text-rose-100/90" : "bg-amber-300/[0.10] text-amber-200"}`}>
          <TriangleAlert size={14} className="flex-shrink-0 self-start mt-[3px]" aria-hidden />
          <div className="min-w-0 flex-1 text-[13px] leading-5">
            {sessiz ? (
              <>
                Sistem {tarihMetni(sonTarama.baslangic)}den beri yeni ilana bakamadı.
                <span className="block text-[12px] opacity-85">Haber ver, düzeltilsin.</span>
              </>
            ) : (
              <>Son deneme {tarihMetni(sonTarama.baslangic)} aksadı; sistem kendisi yeniden deneyecek.</>
            )}
          </div>
          {tetik}
        </div>
      ) : (
        <div className="mb-3 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-[14px] leading-5 text-[var(--k-t1)]">
              {sonZiyaret ? (
                ziyarettenBeriYeni > 0 ? (
                  <>
                    Son bakışından beri <span className="font-medium text-[var(--accent-light)]">{ziyarettenBeriYeni} yeni ilan</span>
                  </>
                ) : (
                  "Son bakışından beri yeni ilan yok"
                )
              ) : (
                `Bugün ${bugun?.yeni ?? 0} yeni ilan bulundu`
              )}
            </p>
            {/* "Bakmak" is the sister's verb above; the system "checks". Today's count only once. */}
            <p className="truncate text-[12px] leading-[18px] text-[var(--k-t2)]">
              {sonKontrol
                ? `Siteler en son ${tarihMetni(sonKontrol)} kontrol edildi${
                    bugun && sonZiyaret ? ` · bugün ${bugun.kaynak} siteden ${bugun.yeni} yeni ilan` : ""
                  }`
                : "Siteler henüz kontrol edilmedi"}
            </p>
            {toplamBakilan !== null && (
              <p className="truncate text-[12px] leading-[18px] text-[var(--k-t2)]">Şimdiye kadar {toplamBakilan.toLocaleString("tr-TR")} ilana bakıldı</p>
            )}
          </div>
          {tetik}
        </div>
      )}

      {/* Süzgeç: birden fazla şehir varsa şehir çipleri, her zaman "son 24 saat". Belirsiz konum gizlenmez. */}
      {!profilBos && (sehirSecenekleri.length > 1 || son24 || eslesmeVarMi(gruplar)) && (
        <div className="mb-4 flex flex-wrap gap-2">
          {sehirSecenekleri.length > 1 &&
            sehirSecenekleri.map((sehir) => {
              const aktif = secilenSehirler.includes(sehir);
              return (
                <button key={sehir} type="button" onClick={() => sehirDegistir(sehir)} aria-pressed={aktif} className={cipSinifi(aktif)}>
                  {aktif && <Check size={12} aria-hidden />}
                  {sehir}
                </button>
              );
            })}
          <button type="button" onClick={() => onSuzgec(secilenSehirler, !son24)} aria-pressed={son24} className={cipSinifi(son24)}>
            {son24 && <Check size={12} aria-hidden />}
            Son 24 saat
          </button>
          {suzgecAcik && (
            <button
              type="button"
              onClick={() => onSuzgec([], false)}
              className={`h-10 rounded-full px-3 text-[12.5px] text-[var(--k-t2)] transition-colors hover:bg-[var(--k-chip)] hover:text-[var(--k-t1)] ${ODAK}`}
            >
              Süzgeci kaldır
            </button>
          )}
        </div>
      )}

      {listeHatasi && (
        <div className="mb-4 flex items-start gap-3 rounded-2xl bg-rose-300/[0.10] p-3">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-5 text-[var(--k-t1)]">İlanlar şu an yüklenemedi. Sayfayı yenile; düzelmezse haber ver.</p>
            {/* Raw error folded away for the developer */}
            <details className="mt-0.5 text-[11.5px] text-[var(--k-t2)]">
              <summary className={`flex min-h-8 w-fit cursor-pointer items-center rounded-sm ${ODAK}`}>Teknik ayrıntı</summary>
              <p className="break-words">{listeHatasi}</p>
            </details>
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className={`h-10 flex-shrink-0 rounded-xl bg-white/[0.08] px-4 text-[13px] text-[var(--k-t1)] transition-colors hover:bg-white/[0.12] ${ODAK}`}
          >
            Yenile
          </button>
        </div>
      )}

      {profilBos ? (
        <div className="rounded-2xl p-6 text-center ring-1 ring-[var(--k-hair)]">
          <p className="text-[13.5px] leading-5 text-[var(--k-t2)]">Önce kendini anlat; sana uygun ilanları buna göre ararız.</p>
          <button
            type="button"
            onClick={onProfileGit}
            className={`mt-4 h-11 rounded-xl bg-[var(--accent)] px-5 text-[13px] font-medium text-[var(--background)] transition-colors hover:bg-[var(--accent-light)] ${ODAK}`}
          >
            Profilini oluştur
          </button>
        </div>
      ) : toplam === 0 ? (
        // A failed query is explained above; do not also claim "no ads"
        !listeHatasi && (
          <div className="rounded-2xl p-6 text-center text-[13.5px] leading-5 text-[var(--k-t2)] ring-1 ring-[var(--k-hair)]">
            {suzgecAcik ? (
              <>
                <p>Bu süzgeçle ilan yok.</p>
                <button
                  type="button"
                  onClick={() => onSuzgec([], false)}
                  className={`mt-3 h-10 rounded-xl bg-white/[0.08] px-4 text-[13px] text-[var(--k-t1)] transition-colors hover:bg-white/[0.12] ${ODAK}`}
                >
                  Süzgeci kaldır
                </button>
              </>
            ) : (
              "Şimdilik sana uygun ilan yok. Sistem saat başı bakıyor; bulunca burada ve e-postanda olacak."
            )}
          </div>
        )
      ) : (
        SIRA.map((k) => {
          const liste = gruplar[k];
          if (!liste.length) return null;
          const katlanir = k === "listele";
          const acik = !katlanir || zayifAcik;
          const listeId = `kariyer-grup-${k}`;
          const baslik = (
            <span className="flex items-center gap-2">
              <span className="text-[14px] font-semibold text-[var(--k-t1)]">{GRUP[k].etiket}</span>
              <span className="grid h-5 min-w-5 place-items-center rounded-full bg-white/[0.10] px-1.5 text-[11.5px] tabular-nums text-[var(--k-t2)]">
                {liste.length}
              </span>
            </span>
          );
          return (
            <section key={k} className="mb-6">
              {katlanir ? (
                <>
                  <h2>
                    <button
                      type="button"
                      onClick={zayifDegistir}
                      aria-expanded={acik}
                      aria-controls={listeId}
                      className={`-mx-1 flex h-12 w-[calc(100%+0.5rem)] items-center gap-2 rounded-xl px-1 text-left transition-colors hover:bg-white/[0.04] ${ODAK}`}
                    >
                      <span className="min-w-0 flex-1">
                        {baslik}
                        <span className="mt-0.5 block text-[12px] font-normal text-[var(--k-t2)]">{GRUP[k].aciklama}</span>
                      </span>
                      <ChevronDown
                        size={16}
                        aria-hidden
                        className={`flex-shrink-0 text-[var(--k-t2)] transition-transform duration-150 motion-reduce:transition-none ${acik ? "rotate-180" : ""}`}
                      />
                    </button>
                  </h2>
                  {!acik && (
                    // Same action as the heading button; kept out of the tab order to avoid a duplicate stop
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden
                      onClick={zayifDegistir}
                      className="mt-0.5 min-h-10 text-left text-[12.5px] text-[var(--k-t2)] transition-colors hover:text-[var(--k-t1)]"
                    >
                      {liste.length} ilan gizli · göster
                    </button>
                  )}
                </>
              ) : (
                <>
                  <h2>{baslik}</h2>
                  <p className="mt-0.5 text-[12px] text-[var(--k-t2)]">{GRUP[k].aciklama}</p>
                </>
              )}
              {acik && (
                <div id={listeId} className="mt-2 space-y-2">
                  {liste.map((e) => (
                    <EslesmeKarti key={e.ilan_id} e={e} onGeriBildir={onGeriBildir} onBasvuru={onBasvuru} yeni={!!sonZiyaret && e.degerlendirildi > sonZiyaret} />
                  ))}
                </div>
              )}
            </section>
          );
        })
      )}

      {/* Full list incl. eliminated ads: a quiet row at the end, always reachable */}
      {!profilBos && (
        <button
          type="button"
          onClick={onTumuGit}
          className={`mt-3 flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--k-chip)] px-3 text-[13px] text-[var(--k-t2)] transition-colors hover:bg-[var(--k-chip-hover)] hover:text-[var(--k-t1)] ${ODAK}`}
        >
          {/* The full list loads at most 300 rows; the count must not promise more */}
          <span className="min-w-0 truncate">
            Bakılan bütün ilanlar (uymayanlar dahil)
            {toplamInceleme != null && toplamInceleme > 0 ? ` · ${toplamInceleme > 300 ? "son 300" : toplamInceleme}` : ""}
          </span>
          <ChevronRight size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

/** Hızlı sebepler — ablam tıklasın, yazmasın. Metin kutusu yine var, isteyen yazar. */
// "Zaten başvurdum" burada YOK: ilgisizlik değil ilgi; olumsuz örnek olarak modele gidiyordu (denetim bulgusu)
const SEBEPLER = ["Alanım değil", "Şartları taşımıyorum", "Şehir / mesafe", "Maaş düşük"] as const;

/** Eşleşme var mı — süzgeç satırı boş listede de görünsün ama hiç eşleşme yokken görünmesin */
const eslesmeVarMi = (g: Record<Karar, Eslesme[]>) => SIRA.some((k) => g[k].length > 0);

function EslesmeKarti({
  e,
  onGeriBildir,
  onBasvuru,
  yeni = false,
}: {
  e: Eslesme;
  onGeriBildir: (e: Eslesme, gb: GeriBildirim | null, not?: string | null) => void;
  onBasvuru: (e: Eslesme, basvurdu: boolean) => void;
  yeni?: boolean;
}) {
  const sonuk = e.geri_bildirim === "ilgilenmedim";
  const basvurdu = !!e.basvuru_durumu;
  // "İlgilenmedim" iki adım: önce sebep paneli açılır, kaydedince işaretlenir.
  // Kaydetmeden kapatırsa hiçbir şey değişmez — yanlışlıkla basılan tuş kayıt olmasın.
  const [panelAcik, setPanelAcik] = useState(false);
  const [secili, setSecili] = useState<string[]>([]);
  const [metin, setMetin] = useState("");
  // Details (full reason, tags, source) open from the "why it fits" row
  const [gerekceAcik, setGerekceAcik] = useState(false);
  const ayrintiId = useId();
  const panelBaslik = useRef<HTMLParagraphElement>(null);
  const uymazDugme = useRef<HTMLButtonElement>(null);
  const basvuruDugme = useRef<HTMLButtonElement>(null);
  const geriAlDugme = useRef<HTMLButtonElement>(null);
  /** Where focus lands after the card swaps between its full and folded forms (the old button unmounts) */
  const odakHedefi = useRef<"geriAl" | "uymaz" | "basvuru" | null>(null);
  const katli = sonuk && !basvurdu;

  // Move focus into the reason panel when it opens
  useEffect(() => {
    if (panelAcik) panelBaslik.current?.focus();
  }, [panelAcik]);

  useEffect(() => {
    const hedef = odakHedefi.current;
    if (!hedef) return;
    odakHedefi.current = null;
    (hedef === "geriAl" ? geriAlDugme : hedef === "uymaz" ? uymazDugme : basvuruDugme).current?.focus();
  }, [katli]);

  const ilgilenmedimTikla = () => {
    if (sonuk) {
      odakHedefi.current = "uymaz";
      onGeriBildir(e, null); // geri al
      return;
    }
    setPanelAcik((a) => !a);
  };
  const kaydet = () => {
    const not = [...secili, metin.trim()].filter(Boolean).join(", ") || null;
    odakHedefi.current = "geriAl";
    onGeriBildir(e, "ilgilenmedim", not);
    setPanelAcik(false);
    setSecili([]);
    setMetin("");
  };
  const vazgec = () => {
    setPanelAcik(false);
    uymazDugme.current?.focus();
  };

  const kritik = e.risk === "kritik";

  // "Bana uymaz" marked: fold to one quiet row in place. The ad link, "Başvurdum" and a critical
  // warning stay; "Geri al" restores the full card (and with it "İlgimi çekti").
  if (katli) {
    return (
      <article className={`flex items-center gap-2 rounded-2xl bg-black/[0.06] p-3 ring-1 ${kritik ? "ring-rose-300/25" : "ring-[var(--k-hair)]"}`}>
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] text-[var(--k-t2)]">
            {e.ilan.url ? (
              <a href={e.ilan.url} target="_blank" rel="noopener noreferrer" className={`block truncate rounded-sm hover:text-[var(--accent-light)] ${ODAK}`}>
                {e.ilan.baslik}
                <span className="sr-only"> (yeni sekmede açılır)</span>
              </a>
            ) : (
              <span className="block truncate">{e.ilan.baslik}</span>
            )}
          </h3>
          <p className="truncate text-[12px] text-[var(--k-t2)]">
            {kritik && (
              <span className="text-rose-200">
                <TriangleAlert size={11} className="-mt-0.5 inline" aria-hidden /> Güvenilir görünmüyor ·{" "}
              </span>
            )}
            Uymaz dedin{e.geri_bildirim_notu ? ` · ${e.geri_bildirim_notu}` : ""}
          </p>
        </div>
        <button
          ref={basvuruDugme}
          type="button"
          onClick={() => {
            odakHedefi.current = "basvuru";
            onBasvuru(e, true);
          }}
          aria-label={`${e.ilan.baslik}: başvurdum olarak işaretle`}
          className={`h-10 flex-shrink-0 rounded-xl bg-[var(--accent)]/12 px-3 text-[13px] text-[var(--accent-light)] transition-colors hover:bg-[var(--accent)]/20 ${ODAK}`}
        >
          Başvurdum
        </button>
        <button
          ref={geriAlDugme}
          type="button"
          onClick={ilgilenmedimTikla}
          aria-label={`${e.ilan.baslik}: “Bana uymaz” işaretini geri al`}
          className={`h-10 flex-shrink-0 rounded-xl bg-white/[0.06] px-3 text-[13px] text-[var(--k-t2)] transition-colors hover:bg-white/[0.10] hover:text-[var(--k-t1)] ${ODAK}`}
        >
          Geri al
        </button>
      </article>
    );
  }

  const kalan = kalanGun(e.ilan.son_basvuru);
  // Prompt v2 fields; empty for ads scored before it
  const ek = ekDogrula(e.olcum?.ek) ?? {};
  const { kadro, sart } = kadroAyir(ek.uygunKadro);
  const { sirket, sehir } = e.ilan;
  // With the post as headline and no institution stored (İŞKUR Kamu), the official title says who is hiring
  const kurum = sirket ? okunurYazim(sirket) : kadro ? okunurYazim(e.ilan.baslik) : "";
  const il = sehir ? okunurYazim(sehir) : "";
  // The post she can apply to is the headline; announcement titles rarely name it
  const baslik = kadro ?? kisaBaslik(e.ilan.baslik, sirket);
  const uyan = e.uyusan.join(", ");
  const dogrula = ek.dogrula ?? [];
  const nasil = [ek.basvuruYolu, ek.sinavTarihi ? `sınav ${kisaGun(ek.sinavTarihi)}` : ""].filter(Boolean).join(" · ");
  // The face carries one line about fit; everything else opens under it
  const uyari = e.uyusmayan.length
    ? `Uymayan: ${e.uyusmayan.join(", ")}`
    : dogrula.length
      ? `Başvurmadan önce ${dogrula.length} şeyi kontrol et`
      : "";
  const sonGun =
    kalan === null ? "" : kalan < 0 ? "Süresi geçti" : kalan === 0 ? "Bugün son gün" : kalan === 1 ? "Yarın son gün" : kalan <= 3 ? `Son ${kalan} gün` : `Son gün ${kisaGun(e.ilan.son_basvuru!)}`;
  const orta = !!e.risk && !kritik;
  const halka = kritik ? "ring-rose-300/30" : basvurdu ? "ring-[var(--accent)]/25" : "ring-[var(--k-hair)]";
  const kunye = [kaynakEtiketi(e.ilan.kaynak), `${tarihMetni(e.degerlendirildi)} bulundu`].join(" · ");
  const satirlar: [string, string][] = [
    ["Uyan", uyan],
    ["Uymayan", e.uyusmayan.join(", ")],
    ["Şart", sart ?? ""],
    ["Başvuru", nasil],
    ["Son gün", kalan !== null && kalan >= 0 ? `${kisaGun(e.ilan.son_basvuru!)} · ${kalan === 0 ? "bugün" : `${kalan} gün kaldı`}` : ""],
    ["Belgeler", ek.belgeler?.join(", ") ?? ""],
  ];

  return (
    // Applied cards differ by ring and button only: a lighter ground washed the small text out
    <article className={`rounded-2xl bg-[var(--k-card)] p-4 ring-1 ${halka}`}>
      {/* 1: what she can apply to, and how well it fits */}
      <div className="flex items-start gap-3">
        <h3 className="min-w-0 flex-1 break-words text-[15.5px] font-semibold leading-[21px] text-[var(--k-t1)]">
          {e.ilan.url ? (
            <a
              href={e.ilan.url}
              target="_blank"
              rel="noopener noreferrer"
              className={`line-clamp-2 rounded-sm transition-colors hover:text-[var(--accent-light)] ${ODAK}`}
            >
              {baslik}
              <span className="sr-only"> (yeni sekmede açılır)</span>
            </a>
          ) : (
            <span className="line-clamp-2">{baslik}</span>
          )}
        </h3>
        <span className={`flex h-[21px] flex-shrink-0 items-center rounded-md px-1.5 text-[12px] font-semibold tabular-nums ${KARAR_STIL[e.karar]}`}>
          <span aria-hidden>Uyum {e.puan}</span>
          <span className="sr-only">Uyum {e.puan}/100</span>
        </span>
      </div>

      {/* 2: who and by when; the institution truncates first */}
      <p className="mt-0.5 flex text-[13px] leading-[19px] text-[var(--k-t2)]">
        {yeni && <span className="flex-shrink-0 whitespace-pre font-semibold text-[var(--accent-light)]">Yeni · </span>}
        {(kurum || !il) && <span className="min-w-0 truncate">{kurum || kaynakEtiketi(e.ilan.kaynak)}</span>}
        {il && <span className="max-w-[40%] flex-shrink-0 truncate whitespace-pre">{kurum ? ` · ${il}` : il}</span>}
        {sonGun && (
          <span className={`flex-shrink-0 whitespace-pre ${kalan !== null && kalan <= 3 ? "font-semibold text-amber-200" : ""}`}> · {sonGun}</span>
        )}
      </p>

      {kritik && <UyariSeridi risk={e.risk!} uyarilar={e.uyarilar} className="mt-2" />}

      {/* 3: one line about fit, which opens the details */}
      <button
        type="button"
        onClick={() => setGerekceAcik((a) => !a)}
        aria-expanded={gerekceAcik}
        aria-controls={ayrintiId}
        className={`-mx-2 mt-1 flex h-9 w-[calc(100%+1rem)] items-center gap-1.5 rounded-lg px-2 text-left text-[13px] transition-colors hover:bg-white/[0.04] ${ODAK}`}
      >
        {uyari || orta ? (
          <>
            <TriangleAlert size={14} aria-hidden className="flex-shrink-0 text-amber-200" />
            <span className="min-w-0 truncate text-amber-200">{orta ? "Şüpheli noktalar var, kontrol et" : uyari}</span>
          </>
        ) : (
          <span className="text-[var(--k-t2)]">Ayrıntılar</span>
        )}
        {(uyari || orta) && <span className="sr-only">, ayrıntılar</span>}
        <ChevronDown
          size={16}
          aria-hidden
          className={`ml-auto flex-shrink-0 text-[var(--k-t2)] transition-transform duration-150 motion-reduce:transition-none ${gerekceAcik ? "rotate-180" : ""}`}
        />
      </button>

      {gerekceAcik && (
        <div id={ayrintiId} className="mb-3 mt-1 space-y-2.5 rounded-xl bg-[var(--k-card-open)] p-3 text-[13px] leading-5 text-[var(--k-t2)]">
          {e.gerekce && <p className="text-[var(--k-t1)]">{e.gerekce}</p>}
          {dogrula.length > 0 && (
            <div className="text-amber-200">
              {/* Already the line above when nothing is missing */}
              {(e.uyusmayan.length > 0 || orta) && <p className="font-medium">Başvurmadan önce kontrol et</p>}
              <ul className="list-disc pl-4">
                {dogrula.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            </div>
          )}
          {orta && <UyariSeridi risk={e.risk!} uyarilar={e.uyarilar} />}
          <dl className="space-y-1">
            {satirlar
              .filter(([, deger]) => deger)
              .map(([ad, deger]) => (
                <div key={ad} className="flex gap-2">
                  <dt className="w-[68px] flex-shrink-0 text-[var(--k-t3)]">{ad}</dt>
                  <dd className="min-w-0 break-words">{deger}</dd>
                </div>
              ))}
          </dl>
          {/* The headline is shortened or is the fitting post; the official title stays readable here */}
          <p className="break-words text-[12px] leading-[17px] text-[var(--k-t3)]">
            {[e.ilan.baslik, sirket && !sadelestir(e.ilan.baslik).includes(sadelestir(sirket)) ? okunurYazim(sirket) : "", il].filter(Boolean).join(" · ")}
            <span className="mt-0.5 block">{kunye}</span>
            {e.kopyalar && e.kopyalar.length > 0 && (
              <span className="mt-0.5 block">
                Aynı ilan ayrıca:{" "}
                {e.kopyalar.map((k, i) => (
                  <span key={`${k.kaynak}-${i}`}>
                    {i > 0 && ", "}
                    {k.url ? (
                      <a href={k.url} target="_blank" rel="noopener noreferrer" className={`rounded-sm text-[var(--k-t2)] underline underline-offset-2 hover:text-[var(--k-t1)] ${ODAK}`}>
                        {kaynakEtiketi(k.kaynak)}
                        <span className="sr-only"> (yeni sekmede açılır)</span>
                      </a>
                    ) : (
                      kaynakEtiketi(k.kaynak)
                    )}
                  </span>
                ))}
              </span>
            )}
          </p>
        </div>
      )}

      {/* 4: actions. On an applied card the two opinions are hidden (they are locked anyway) */}
      <div className="mt-1 flex items-center gap-2">
        {e.ilan.url && (
          // Same link as the title, so it stays out of the tab order
          <a
            href={e.ilan.url}
            target="_blank"
            rel="noopener noreferrer"
            tabIndex={-1}
            aria-hidden
            className="flex h-10 min-w-0 flex-1 items-center justify-center rounded-xl bg-[var(--accent)]/12 px-2 text-[13.5px] font-semibold text-[var(--accent-light)] transition-colors hover:bg-[var(--accent)]/20 sm:flex-none sm:px-7"
          >
            İlanı aç
          </a>
        )}
        <EylemDugmesi
          ref={basvuruDugme}
          aktif={basvurdu}
          birincil={basvurdu}
          onClick={() => {
            setPanelAcik(false);
            onBasvuru(e, !basvurdu);
          }}
          Ikon={basvurdu ? CircleCheckBig : null}
          etiket={basvurdu ? "Başvurdun" : "Başvurdum"}
        />
        {!basvurdu && (
          <span className="ml-auto flex flex-shrink-0">
            <EylemDugmesi
              yalnizIkon
              aktif={e.geri_bildirim === "ilgilendim" && !panelAcik}
              onClick={() => {
                // Tek değer: biri seçilince öbürü düşer; açık sebep paneli de kapanır
                setPanelAcik(false);
                onGeriBildir(e, e.geri_bildirim === "ilgilendim" ? null : "ilgilendim");
              }}
              Ikon={ThumbsUp}
              etiket="İlgimi çekti"
            />
            <EylemDugmesi
              ref={uymazDugme}
              yalnizIkon
              aktif={sonuk || panelAcik}
              aktifSinif="bg-black/[0.18] text-[var(--k-t1)]"
              onClick={ilgilenmedimTikla}
              Ikon={ThumbsDown}
              etiket="Bana uymaz"
            />
          </span>
        )}
      </div>

      {panelAcik && !sonuk && (
        <div
          role="group"
          aria-label="Neden uymadı?"
          className="mt-2 rounded-xl bg-white/[0.05] p-3"
          onKeyDown={(ev) => {
            if (ev.key === "Escape") {
              ev.stopPropagation();
              vazgec();
            }
          }}
        >
          <p ref={panelBaslik} tabIndex={-1} className="text-[13px] font-semibold text-[var(--k-t1)] outline-none">
            Neden uymadı?
          </p>
          <p className="mt-0.5 text-[12px] text-[var(--k-t2)]">Seçersen benzerlerini daha az gösteririz. Boş da bırakabilirsin.</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {SEBEPLER.map((sebep) => {
              const acik = secili.includes(sebep);
              return (
                <button
                  key={sebep}
                  type="button"
                  aria-pressed={acik}
                  onClick={() => setSecili((l) => (acik ? l.filter((x) => x !== sebep) : [...l, sebep]))}
                  className={cipSinifi(acik)}
                >
                  {acik && <Check size={12} aria-hidden />}
                  {sebep}
                </button>
              );
            })}
          </div>
          <input
            value={metin}
            onChange={(ev) => setMetin(ev.target.value)}
            onKeyDown={(ev) => ev.key === "Enter" && kaydet()}
            placeholder="Başka bir sebep (isteğe bağlı)"
            aria-label="Başka bir sebep (isteğe bağlı)"
            className={`mt-2 h-10 w-full rounded-xl border border-white/[0.08] bg-[var(--surface)] px-3 text-[13px] text-[var(--k-t1)] placeholder-[var(--k-t3)] ${GIRDI_ODAK}`}
          />
          <div className="mt-2 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={vazgec}
              className={`h-10 rounded-xl px-4 text-[13px] text-[var(--k-t2)] transition-colors hover:bg-white/[0.06] hover:text-[var(--k-t1)] ${ODAK}`}
            >
              Vazgeç
            </button>
            <button
              type="button"
              onClick={kaydet}
              className={`h-10 rounded-xl bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--background)] transition-colors hover:bg-[var(--accent-light)] ${ODAK}`}
            >
              Kaydet
            </button>
          </div>
        </div>
      )}

    </article>
  );
}

/**
 * Kırmızı bayrak şeridi. Puan tavanı kodda uygulanıyor (lib/kariyer.ts riskliPuan);
 * burası ablama NEDENİNİ söylüyor — "puan neden 40" sorusu cevapsız kalmasın.
 */
function UyariSeridi({ risk, uyarilar, className = "" }: { risk: Risk; uyarilar: string[]; className?: string }) {
  const kritik = risk === "kritik";
  return (
    <div
      className={`flex items-start gap-2 rounded-xl px-3 py-2 text-[12.5px] leading-[18px] ${
        kritik ? "bg-rose-300/[0.10] text-rose-100/90" : "bg-amber-300/[0.10] text-amber-200"
      } ${className}`}
    >
      <TriangleAlert size={14} className="mt-0.5 flex-shrink-0" aria-hidden />
      <div>
        <span className="font-medium">{kritik ? "Dikkat, bu ilan güvenilir görünmüyor" : "Kontrol et, şüpheli noktalar var"}</span>
        {uyarilar.length > 0 && <span className="text-current/80">: {uyarilar.join(", ")}</span>}
        {kritik && <span className="block text-[11.5px] opacity-80">Para, kimlik ya da kart bilgisi isteyen ilana başvurma.</span>}
      </div>
    </div>
  );
}

/**
 * Başvurularım: başvurduğun ilanlar, en eskisi üstte (cevap en çok onun için
 * gecikmiştir). 10 günü geçip cevap gelmeyenlerde "takip et" satırı — akşam
 * e-postasındaki hatırlatmayla aynı kural (lib/kariyer.ts takipGerekli).
 */
function BasvurularEkrani({
  liste,
  simdi,
  onGeriAl,
  onYenidenEkle,
}: {
  liste: Eslesme[] | null;
  simdi: number;
  onGeriAl: (e: Eslesme) => void;
  onYenidenEkle: (e: Eslesme) => void;
}) {
  // Rows removed during this visit stay in place, faded, with "Geri al": the button must not read as
  // "withdraw my application" with no way back. Snapshot keeps the original application date.
  const [cikarilan, setCikarilan] = useState<Record<string, Eslesme>>({});
  if (liste === null) return <SatirIskeleti adet={5} />;
  const kalanlar = Object.values(cikarilan).filter((c) => !liste.some((x) => x.ilan_id === c.ilan_id));
  if (!liste.length && !kalanlar.length) {
    return (
      <div className="rounded-2xl p-6 text-center text-[13.5px] leading-5 text-[var(--k-t2)] ring-1 ring-[var(--k-hair)]">
        Henüz başvuru işaretlemedin. Bir ilana başvurunca kartındaki “Başvurdum”a bas; burada görürsün. 10 gün cevap gelmezse akşam e-postası hatırlatır.
      </div>
    );
  }
  const gunOnce = (ts: string | null) => (ts ? Math.floor((simdi - new Date(ts).getTime()) / 86_400_000) : null);
  const cikarildiMi = (e: Eslesme) => !liste.some((x) => x.ilan_id === e.ilan_id);
  const satirlar = [...liste, ...kalanlar].sort((x, y) => (gunOnce(y.basvuru_ts) ?? 0) - (gunOnce(x.basvuru_ts) ?? 0));
  const takipSayisi = liste.filter((e) => takipGerekli(e.basvuru_durumu, e.basvuru_ts, null, new Date(simdi)) !== null).length;
  return (
    <div className="animate-fade-in motion-reduce:animate-none">
      <p className="mb-3 text-[12.5px] leading-[18px] text-[var(--k-t2)]">
        {liste.length} başvurun var
        {takipSayisi > 0 && <span className="text-amber-200"> · {takipSayisi} tanesine 10 günden uzun süredir cevap yok</span>}
      </p>
      <div className="space-y-2">
        {satirlar.map((e) => {
          const cikti = cikarildiMi(e);
          const gun = gunOnce(e.basvuru_ts);
          const takip = !cikti && takipGerekli(e.basvuru_durumu, e.basvuru_ts, null, new Date(simdi)) !== null;
          const meta = [
            e.ilan?.sirket,
            e.ilan?.sehir,
            kaynakEtiketi(e.ilan?.kaynak ?? ""),
            gun !== null ? `${gun === 0 ? "bugün" : `${gun} gün önce`} başvurdun` : null,
            e.ilan?.kaldirildi ? "ilan sitede kaldırıldı" : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              key={e.ilan_id}
              className={`flex items-center gap-2 rounded-2xl p-3 ring-1 ring-[var(--k-hair)] ${cikti ? "bg-black/[0.06]" : "bg-[var(--k-card)]"}`}
            >
              <div className="min-w-0 flex-1">
                <p className={`text-[14px] font-medium ${cikti ? "text-[var(--k-t2)]" : "text-[var(--k-t1)]"}`}>
                  {e.ilan?.url ? (
                    <a href={e.ilan.url} target="_blank" rel="noopener noreferrer" className={`block truncate rounded-sm hover:text-[var(--accent-light)] ${ODAK}`}>
                      {e.ilan.baslik}
                      <span className="sr-only"> (yeni sekmede açılır)</span>
                    </a>
                  ) : (
                    <span className="block truncate">{e.ilan?.baslik}</span>
                  )}
                </p>
                {cikti ? (
                  <p className="truncate text-[12px] text-[var(--k-t2)]">Listeden çıkarıldı; şirketteki başvurun etkilenmez</p>
                ) : (
                  meta && <p className="truncate text-[12px] text-[var(--k-t2)]">{meta}</p>
                )}
                {takip && (
                  <p className="mt-1 flex w-fit max-w-full items-start gap-1 rounded-md bg-amber-300/[0.10] px-1.5 py-0.5 text-[11.5px] text-amber-200">
                    <TriangleAlert size={11} className="mt-[3px] flex-shrink-0" aria-hidden />
                    <span>{gun} gündür cevap yok; kurumu arayıp sorabilirsin</span>
                  </p>
                )}
              </div>
              {cikti ? (
                <button
                  type="button"
                  onClick={() => {
                    // Undo: re-mark from the snapshot (as "not applied" so the counter goes up again)
                    onYenidenEkle({ ...e, basvuru_durumu: null });
                    setCikarilan((m) => {
                      const geri = { ...m };
                      delete geri[e.ilan_id];
                      return geri;
                    });
                  }}
                  aria-label={`${e.ilan?.baslik ?? "İlan"}: listeye geri al`}
                  className={`h-10 flex-shrink-0 rounded-xl bg-[var(--accent)]/12 px-3 text-[13px] text-[var(--accent-light)] transition-colors hover:bg-[var(--accent)]/20 ${ODAK}`}
                >
                  Geri al
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCikarilan((m) => ({ ...m, [e.ilan_id]: e }));
                    onGeriAl(e);
                  }}
                  aria-label={`${e.ilan?.baslik ?? "İlan"}: başvuru işaretini kaldır`}
                  className={`h-10 flex-shrink-0 rounded-xl bg-white/[0.06] px-3 text-[13px] text-[var(--k-t2)] transition-colors hover:bg-white/[0.10] hover:text-[var(--k-t1)] ${ODAK}`}
                >
                  İşareti kaldır
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Card action button. Default: labelled, shares the row's width on a phone. yalnizIkon:
 * square; the label becomes its name and tooltip. birincil: accent-tinted.
 */
function EylemDugmesi({
  aktif,
  onClick,
  Ikon,
  etiket,
  birincil = false,
  yalnizIkon = false,
  aktifSinif = "bg-[var(--accent)]/15 text-[var(--accent-light)]",
  ref,
}: {
  aktif: boolean;
  onClick: () => void;
  Ikon: typeof ThumbsUp | null;
  etiket: string;
  birincil?: boolean;
  yalnizIkon?: boolean;
  aktifSinif?: string;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  const durum = birincil
    ? "bg-[var(--accent)]/25 text-[var(--accent-light)]"
    : aktif
      ? aktifSinif
      : `${yalnizIkon ? "" : "bg-white/[0.05]"} text-[var(--k-t2)] hover:bg-white/[0.08] hover:text-[var(--k-t1)]`;
  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-pressed={aktif}
      aria-label={yalnizIkon ? etiket : undefined}
      title={yalnizIkon ? etiket : undefined}
      className={`flex h-10 items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-medium transition-colors ${
        yalnizIkon ? "w-10 flex-shrink-0" : "min-w-0 flex-1 px-2 sm:flex-none sm:px-6"
      } ${ODAK} ${durum}`}
    >
      {Ikon && <Ikon size={yalnizIkon ? 16 : 15} className="flex-shrink-0" aria-hidden />}
      {!yalnizIkon && <span className="truncate">{etiket}</span>}
    </button>
  );
}

// ---------------------------------------------------------------- profil

/** Short chip labels for the certificate toggles (SERTIFIKA_ETIKETI is the long form the scorer sees) */
const BELGE_KISA: Record<keyof KisiselBilgiler["sertifikalar"], string> = {
  bilgisayar: "Bilgisayar işletmenliği",
  transkriptBilgisayar: "Transkriptte bilgisayar dersi",
  daktilo: "Daktilo / klavye",
  ozelGuvenlik: "Özel güvenlik kartı",
  ilkYardim: "İlk yardım",
};

/** "B, A2" -> ["B", "A2"]; used for the comma-separated text fields */
const virgulleAyir = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** "78,5" -> 78.5, "" -> null, "abc" -> NaN (kisiselDogrula turns NaN and out-of-range into null) */
const sayiOku = (s: string) => {
  const t = s.trim().replace(",", ".");
  return t ? Number(t) : null;
};
const sayiMetni = (n: number | null) => (n === null ? "" : String(n).replace(".", ","));

/** A failed function (timeout, gateway) answers with HTML: never surface a JSON parse error */
const jsonOku = (res: Response) => res.json().catch(() => null);

/** fetch rejects with a browser-language TypeError ("Failed to fetch", "Load failed") when offline */
const hataMetni = (err: unknown) =>
  err instanceof TypeError ? "Bağlantı kurulamadı. İnternetini kontrol edip yeniden dene." : (err as Error).message;

/** Set when flagging old ads for re-scoring failed; the next save of any kind retries it */
const YENIDEN_BEKLIYOR = "kariyer-yeniden-bekliyor";

/**
 * One screen, one save button (simplified 13.12.2026). Saving re-reads the "about you" text
 * with the model only when the text changed or no profile exists yet, so there is no separate
 * "create profile" step and no list editor. Fields that rarely matter (high school, other KPSS
 * scores, keyboard, residence, shift work, remote work...) are off the screen, but their stored values
 * are kept and still reach the scorer. When the profile changes, the last 7 days' scored ads
 * are flagged for re-scoring automatically (non-destructive: scores and sent-mail flags stay
 * until the worker re-scores them).
 */
function ProfilEkrani({ satir, onKaydedildi }: { satir: ProfilSatiri | null; onKaydedildi: () => Promise<void> | void }) {
  const { addToast } = useToast();
  const kayitliProfil = satir?.profil ?? BOS_PROFIL;
  const kayitliKisisel = kisiselDogrula(kayitliProfil.kisisel ?? BOS_KISISEL);
  const kayitliMetin = (satir?.serbest_metin ?? "").trim();
  const kayitliSehirler = sehirleriDogrula(satir?.sehirler ?? []);
  const kayitliEposta = (satir?.bildirim_eposta ?? "").trim();
  const profilYok = profilBosMu(satir?.profil);

  const [metin, setMetin] = useState(satir?.serbest_metin ?? "");
  const [kisisel, setKisisel] = useState<KisiselBilgiler>(kayitliKisisel);
  // Free-text fields keep their raw text while typing; parsed on every render for compare and save
  const [boyMetni, setBoyMetni] = useState(sayiMetni(kayitliKisisel.boyCm));
  const [kiloMetni, setKiloMetni] = useState(sayiMetni(kayitliKisisel.kiloKg));
  const [ehliyetMetni, setEhliyetMetni] = useState(kayitliKisisel.ehliyetSiniflari.join(", "));
  const [belgeMetni, setBelgeMetni] = useState(kayitliKisisel.digerSertifikalar.join(", "));
  const [sehirMetni, setSehirMetni] = useState(kayitliSehirler.join(", "));
  const [eposta, setEposta] = useState(satir?.bildirim_eposta ?? "");
  const [kaydediliyor, setKaydediliyor] = useState(false);

  const set = <K extends keyof KisiselBilgiler>(alan: K, v: KisiselBilgiler[K]) => setKisisel((d) => ({ ...d, [alan]: v }));

  const okunan = kisiselDogrula({
    ...kisisel,
    boyCm: sayiOku(boyMetni),
    kiloKg: sayiOku(kiloMetni),
    ehliyetSiniflari: virgulleAyir(ehliyetMetni),
    digerSertifikalar: virgulleAyir(belgeMetni),
  });
  // A licence is held or not: the "preparing for" class and its expected date were dropped
  // (owner, 13.12.2026), so a save clears any stored value instead of keeping it hidden
  const yeniKisisel: KisiselBilgiler = { ...okunan, ehliyetHazirlik: "", ehliyetTahmini: "" };
  const boyHatali = boyMetni.trim() !== "" && yeniKisisel.boyCm === null;
  const kiloHatali = kiloMetni.trim() !== "" && yeniKisisel.kiloKg === null;
  const yeniSehirler = sehirleriDogrula(virgulleAyir(sehirMetni));

  const metinDegisti = metin.trim() !== kayitliMetin;
  const kisiselDegisti = JSON.stringify(yeniKisisel) !== JSON.stringify(kayitliKisisel);
  const sehirlerDegisti = JSON.stringify(yeniSehirler) !== JSON.stringify(kayitliSehirler);
  // "Changed?" compares against what was last saved here too: if the refetch after a save
  // fails, the old row must not re-enable the button (a second press would extract again)
  const simdiki = JSON.stringify([metin.trim(), yeniKisisel, yeniSehirler, eposta.trim()]);
  const [sonKayit, setSonKayit] = useState<string | null>(null);
  const degisti = simdiki !== (sonKayit ?? JSON.stringify([kayitliMetin, kayitliKisisel, kayitliSehirler, kayitliEposta]));
  const okumaGerekli = metinDegisti || profilYok;
  const metinKisa = okumaGerekli && metin.trim().length < 20;
  const engel = metinKisa
    ? metin.trim().length === 0
      ? "Önce kendini birkaç cümleyle anlat."
      : `Biraz daha anlat: ${20 - metin.trim().length} harf daha.`
    : boyHatali || kiloHatali
      ? "Boy ve kiloyu yalnız sayıyla yaz."
      : null;

  const kaydet = async () => {
    if (kaydediliyor || engel || !degisti) return;
    setKaydediliyor(true);
    try {
      let profil: KariyerProfili = kayitliProfil;
      if (okumaGerekli) {
        const res = await fetch("/api/kariyer/profil", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ serbestMetin: metin }),
        });
        const data = await jsonOku(res);
        if (!res.ok || !data?.profil) throw new Error(data?.hata ?? "Yazdıkların okunamadı. Biraz sonra yeniden dene.");
        profil = data.profil;
      }
      const res = await fetch("/api/kariyer/profil", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serbestMetin: metin,
          profil: { ...profil, kisisel: yeniKisisel },
          // Sending cities re-opens the city-filter eliminations: only when they changed
          ...(sehirlerDegisti ? { sehirler: yeniSehirler } : {}),
          bildirimEposta: eposta,
        }),
      });
      const data = await jsonOku(res);
      if (!res.ok) throw new Error(data?.hata ?? "Kaydedilemedi. Biraz sonra yeniden dene.");

      // The profile itself changed: older scores belong to the old profile. Flagging is free
      // and keeps every score until the worker replaces it.
      setSonKayit(simdiki);
      let yeniden = 0;
      let yenidenHata = "";
      const bekleyen = localStorage.getItem(YENIDEN_BEKLIYOR) === "1";
      if ((!profilYok && (metinDegisti || kisiselDegisti)) || bekleyen) {
        try {
          const r = await fetch("/api/kariyer/yeniden-degerlendir", { method: "POST" });
          const d = await jsonOku(r);
          if (!r.ok) throw new Error(d?.hata ?? "sunucu yanıt vermedi");
          yeniden = typeof d?.sifirlanan === "number" ? d.sifirlanan : 0;
          localStorage.removeItem(YENIDEN_BEKLIYOR);
        } catch (err) {
          yenidenHata = hataMetni(err);
          localStorage.setItem(YENIDEN_BEKLIYOR, "1");
        }
      }
      if (yenidenHata) {
        addToast(`Kaydedildi, ama eski ilanlar yeniden puanlanmaya alınamadı (${yenidenHata}). Bir dahaki kayıtta yeniden denenecek.`, "error");
      } else {
        const ekler = [
          yeniden ? `son 7 günün ${yeniden} ilanı yeni bilgilerinle yeniden puanlanacak` : "",
          data?.sifirlanan ? `şehir süzgecine takılan ${data.sifirlanan} ilana yeniden bakılacak` : "",
        ].filter(Boolean);
        addToast(ekler.length ? `Kaydedildi: ${ekler.join("; ")}` : "Kaydedildi", "success");
      }
      // Wait for the fresh row so the button cannot be pressed again on the old one
      await onKaydedildi();
    } catch (err) {
      addToast(hataMetni(err), "error");
    } finally {
      setKaydediliyor(false);
    }
  };

  const kartSinifi = "rounded-2xl bg-[var(--k-card)] p-4 ring-1 ring-[var(--k-hair)]";
  const baslikSinifi = "text-[15px] font-semibold text-[var(--k-t1)]";
  const aciklamaSinifi = "mt-1 text-[13px] leading-5 text-[var(--k-t2)]";
  const hataSinifi = "mt-1 block text-[12px] text-rose-300";
  const aktif = degisti && !engel;

  return (
    <div className="animate-fade-in space-y-3 motion-reduce:animate-none">
      <section className={kartSinifi}>
        <h2 className={baslikSinifi}>Kendini anlat</h2>
        <p className={aciklamaSinifi}>Okulun, bölümün, nasıl bir iş istediğin, ne istemediğin. Kendi cümlelerinle.</p>
        <textarea
          value={metin}
          onChange={(e) => setMetin(e.target.value)}
          rows={5}
          aria-label="Kendini anlat"
          placeholder="Örn: Büro yönetimi önlisans mezunuyum. Masa başı memurluk istiyorum; zabıta ya da gece vardiyası istemem."
          className={`mt-3 w-full resize-y rounded-xl border border-white/[0.08] bg-[var(--surface)] p-3.5 text-base leading-relaxed text-[var(--k-t1)] placeholder-[var(--k-t3)] sm:text-[13.5px] ${GIRDI_ODAK}`}
        />
        {!metinDegisti && kayitliProfil.ozet ? (
          <p className="mt-2 text-[12.5px] leading-5 text-[var(--k-t2)]">
            <span className="font-medium text-[var(--k-t1)]">Seni şöyle anladım:</span> {kayitliProfil.ozet}
          </p>
        ) : metinDegisti && !metinKisa ? (
          <p className="mt-2 text-[12px] text-[var(--k-t3)]">Kaydedince yazdıkların yeniden okunur.</p>
        ) : null}
      </section>

      <section className={kartSinifi}>
        <h2 className={baslikSinifi}>Bilgilerin</h2>
        <p className={aciklamaSinifi}>İlanların yaş, boy, ehliyet ve belge şartları bunlarla karşılaştırılır. Bilmediğini boş bırak.</p>
        <div className="mt-4 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2 sm:col-span-1">
              <Alan etiket="Doğum tarihi">
                <input type="date" value={kisisel.dogumTarihi} onChange={(e) => set("dogumTarihi", e.target.value)} className={girdiSinifi} />
              </Alan>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <Alan etiket="Ehliyet sınıfın">
                <input value={ehliyetMetni} onChange={(e) => setEhliyetMetni(e.target.value)} placeholder="Örn. B · yoksa boş bırak" className={girdiSinifi} />
              </Alan>
            </div>
            <Alan etiket="Boy (cm)">
              <input value={boyMetni} onChange={(e) => setBoyMetni(e.target.value)} inputMode="numeric" placeholder="Örn. 165" aria-invalid={boyHatali} className={girdiSinifi} />
              {boyHatali && <span className={hataSinifi}>Santimetre yaz: 165 gibi</span>}
            </Alan>
            <Alan etiket="Kilo (kg)">
              <input value={kiloMetni} onChange={(e) => setKiloMetni(e.target.value)} inputMode="decimal" placeholder="Örn. 58" aria-invalid={kiloHatali} className={girdiSinifi} />
              {kiloHatali && <span className={hataSinifi}>Kilogram yaz: 58 gibi</span>}
            </Alan>
          </div>
          <div role="group" aria-labelledby="profil-belgeler" aria-describedby="profil-belgeler-aciklama">
            <p id="profil-belgeler" className="mb-0.5 text-[13px] font-medium text-[var(--k-t1)]">Belgelerin</p>
            <p id="profil-belgeler-aciklama" className="mb-2 text-[12px] text-[var(--k-t3)]">Olanlara dokun. Belge isteyen ilan elenmez, yalnız uyarı çıkar.</p>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(BELGE_KISA) as (keyof KisiselBilgiler["sertifikalar"])[]).map((anahtar) => {
                const var_ = kisisel.sertifikalar[anahtar] === "var";
                // Turning a chip off goes back to what was stored ("yok" from the old form stays "yok")
                const kapali = kayitliKisisel.sertifikalar[anahtar] === "yok" ? "yok" : "";
                return (
                  <button
                    key={anahtar}
                    type="button"
                    aria-pressed={var_}
                    onClick={() => set("sertifikalar", { ...kisisel.sertifikalar, [anahtar]: var_ ? kapali : "var" })}
                    className={cipSinifi(var_)}
                  >
                    {var_ && <Check size={12} aria-hidden />}
                    {BELGE_KISA[anahtar]}
                  </button>
                );
              })}
            </div>
            <input
              value={belgeMetni}
              onChange={(e) => setBelgeMetni(e.target.value)}
              aria-label="Başka belgelerin"
              placeholder="Başka belge varsa yaz (SRC, psikoteknik…)"
              className={`${girdiSinifi} mt-2`}
            />
          </div>
        </div>
      </section>

      <section className={kartSinifi}>
        <h2 className={baslikSinifi}>Şehir ve e-posta</h2>
        <div className="mt-3 space-y-4">
          <Alan etiket="Şehirler" aciklama="Virgülle ayır. Boş bırakırsan her yer.">
            <input value={sehirMetni} onChange={(e) => setSehirMetni(e.target.value)} placeholder="Örn. İstanbul, Kocaeli" className={girdiSinifi} />
          </Alan>
          <Alan etiket="E-posta" aciklama="Sana çok uygun ilanlar buraya gelir.">
            <input value={eposta} onChange={(e) => setEposta(e.target.value)} type="email" placeholder="Örn. ad@ornek.com" className={girdiSinifi} />
          </Alan>
        </div>
      </section>

      <div className="glass sticky bottom-4 z-10 rounded-2xl p-2 shadow-lg shadow-black/20 ring-1 ring-[var(--k-hair)]">
        {(engel || degisti) && (
          <p id="profil-kaydet-ipucu" aria-live="polite" className={`mb-1.5 text-center text-[12px] ${engel ? "text-[var(--k-t2)]" : "text-amber-200/85"}`}>
            {engel ?? "Kaydedilmemiş değişiklik var"}
          </p>
        )}
        <button
          onClick={kaydet}
          disabled={kaydediliyor || !aktif}
          aria-describedby={engel || degisti ? "profil-kaydet-ipucu" : undefined}
          className={`flex h-12 w-full items-center justify-center gap-2 rounded-xl px-5 text-[13.5px] transition-colors disabled:cursor-not-allowed ${ODAK} ${
            aktif
              ? "bg-[var(--accent)] font-medium text-[var(--background)] hover:bg-[var(--accent-light)] disabled:opacity-70"
              : "bg-white/[0.06] text-[var(--k-t2)]"
          }`}
        >
          {kaydediliyor ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden /> : !degisti && !profilYok ? <Check size={14} aria-hidden /> : null}
          {kaydediliyor ? (okumaGerekli ? "Okuyorum ve kaydediyorum…" : "Kaydediliyor…") : degisti || (profilYok && !sonKayit) ? "Kaydet" : "Kaydedildi"}
        </button>
      </div>
    </div>
  );
}

const girdiSinifi = `min-h-11 w-full rounded-xl border border-white/[0.08] bg-[var(--surface)] px-3.5 py-2.5 text-base text-[var(--k-t1)] placeholder-[var(--k-t3)] sm:text-[13.5px] ${GIRDI_ODAK}`;

/**
 * Alan başlığı + girdi. Varsayılan <label>: başlığa tıklayınca girdi odaklanır.
 * `sarmalama`: içinde DÜĞME olan girdiler (etiket listesi) için — <label>'a
 * tıklamak içindeki ilk etiketlenebilir öğeyi tetikler, o da ilk şehrin "×"
 * düğmesi oluyordu: başlığa her tıklamada bir şehir siliniyordu.
 */
function Alan({ etiket, aciklama, children, sarmalama = true }: { etiket: string; aciklama?: string; children: React.ReactNode; sarmalama?: boolean }) {
  const Sarici = sarmalama ? "label" : "div";
  return (
    <Sarici className="block">
      <span className={`block text-[13px] font-medium text-[var(--k-t1)] ${aciklama ? "mb-0.5" : "mb-1.5"}`}>{etiket}</span>
      {aciklama && <span className="mb-1.5 block text-[12px] text-[var(--k-t3)]">{aciklama}</span>}
      {children}
    </Sarici>
  );
}

// Bildirimler — e-posta, Resend ile. Telegram istenmedi; SMTP de gereksiz:
// Resend tek API anahtarıyla çalışıyor, Gmail uygulama şifresi derdi yok.
//
// İki tür bildirim:
//   - GÜÇLÜ eşleşme (karar = bildir): her koşuda, hemen. Genelde tek ilan.
//   - ÖZET (karar = ozet): günde bir kez, 18'den sonraki ilk koşuda tek e-posta.
// Ayrım bildirim yorgunluğuna karşı: "belki"leri anında gönderirsen bir haftada
// susturulur, sonra güçlü eşleşme de ulaşmaz.
//
// .env.local: RESEND_API_KEY, isteğe bağlı RESEND_FROM.
// Alan adı doğrulanmadan Resend yalnızca hesap sahibinin adresine gönderir —
// hesabı ablamın e-postasıyla açmak bu sistem için yeterli (tek alıcı o).

import { Resend } from "resend";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  acilacakKopya,
  baskaCagriKarisabilir,
  ekDogrula,
  duyuruGruplari,
  erkenSon,
  sonBasvuruAni,
  sonSaati,
  ISKUR_KAMU_KOSULU,
  kalanGun,
  kaynakEtiketi,
  METINSIZ_KOSULU,
  okunanKararVerebilirMi,
  okunanKopyaSozSahibiMi,
  OZEL_KAYNAK_LISTESI,
  sadelestir,
  sonBasvuruMetni,
  takipGerekli,
  taramaDustuMu,
  type BasvuruDurumu,
  type DuyuruBilgisi,
  type IlanEki,
} from "../lib/kariyer";
import { donemSirasi } from "../lib/kpss-tercih";

const OZET_SAATI = 18; // Türkiye saati — bu saatten sonra, günde bir kez

function posta() {
  const anahtar = process.env.RESEND_API_KEY;
  if (!anahtar) throw new Error("RESEND_API_KEY tanımlı değil.");
  return new Resend(anahtar);
}

/** Alan adı doğrulanmamışsa Resend'in kendi adresi; doğrulanmışsa kendi adresin */
const gonderen = () => process.env.RESEND_FROM || "Ablam Kariyer <onboarding@resend.dev>";

async function gonder(alici: string, konu: string, metin: string, html: string) {
  const { error } = await posta().emails.send({
    from: gonderen(),
    to: alici,
    subject: konu,
    text: metin,
    html,
  });
  if (error) throw new Error(`Resend: ${error.message}`);
}

function turkiyeSaati(): number {
  return Number(
    new Intl.DateTimeFormat("tr-TR", { hour: "numeric", hour12: false, timeZone: "Europe/Istanbul" })
      .format(new Date())
  );
}

/** "2026-09-18" biçiminde Türkiye günü */
const turkiyeGunu = (t: Date = new Date()) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(t);

/**
 * Bugün özet gitti mi? Gönderim kariyer_taramalar'a "ozet" satırı olarak
 * yazılıyor (arayüz ve nabız bu satırları tarama saymıyor). İlk sürüm yalnızca
 * 18:xx koşusunda gönderiyordu; koşu uzayıp o saati kaçırınca özet ertesi güne
 * kalıyordu (denetim bulgusu).
 */
async function bugunOzetGittiMi(db: SupabaseClient): Promise<boolean> {
  const { data } = await db
    .from("kariyer_taramalar")
    .select("baslangic")
    .eq("kaynak", "ozet")
    .order("baslangic", { ascending: false })
    .limit(1)
    .maybeSingle();
  return !!data && turkiyeGunu(new Date(data.baslangic)) === turkiyeGunu();
}

interface EslesmeSatiri {
  ilan_id: string;
  puan: number;
  gerekce: string | null;
  uyusan: string[];
  uyusmayan: string[];
  risk?: string | null;
  uyarilar?: string[];
  kariyer_ilanlar: {
    baslik: string;
    sirket: string | null;
    sehir: string | null;
    url: string | null;
    kaynak: string;
    son_basvuru: string | null;
    /** The deadline with its closing hour when known (lib/kariyer.ts sonBasvuruAni); the earliest of the copies once grouped */
    son?: string | null;
  } | null;
  /** Other official sites carrying the same announcement (labels), filled by kopyalariAyikla */
  ayrica?: string[];
  /** Scoring measurement; `ek` holds prompt v2's practical fields */
  olcum?: { ek?: unknown } | null;
}

/** Embedded ad row -> the row with "son" (the deadline with Kariyer Kapısı's closing hour) */
function ilanSatiri(ham: unknown): EslesmeSatiri["kariyer_ilanlar"] {
  const satir = ((Array.isArray(ham) ? ham[0] : ham) ?? null) as (NonNullable<EslesmeSatiri["kariyer_ilanlar"]> & { bit?: string | null }) | null;
  if (!satir) return null;
  const { bit, ...ilan } = satir;
  return { ...ilan, son: sonBasvuruAni(ilan.son_basvuru, bit) };
}
/** The deadline to print and to test against now: with the hour when one is known */
const sonu = (i: EslesmeSatiri["kariyer_ilanlar"] | undefined): string | null => i?.son ?? i?.son_basvuru ?? null;

/** Re-scored from "bakmaya değer" to a strong match after it was mailed (worker/degerlendir.ts) */
const yukseldiMi = (e: EslesmeSatiri) => (e.olcum as { yukseldi?: unknown } | null | undefined)?.yukseldi === true;

/** Prompt v2's fields of a waiting ad, validated; empty when the ad was scored before v2 */
const ekOku = (e: EslesmeSatiri): IlanEki => ekDogrula(e.olcum?.ek) ?? {};

/** "Büro Personeli · önlisans · P93 ≥ 70" and how to apply, as short lines; nothing for an old row */
function ekSatirlari(e: EslesmeSatiri): string[] {
  const ek = ekOku(e);
  return [
    yukseldiMi(e) ? "Bu ilan sana daha önce “bakmaya değer” diye gelmişti; ilan yeniden okununca güçlü eşleşme çıktı." : "",
    ek.uygunKadro ? `Sana uyan kadro: ${ek.uygunKadro}` : "",
    [ek.basvuruYolu ? `Başvuru: ${ek.basvuruYolu}` : "", ek.sinavTarihi ? `sınav ${kisaTarih(ek.sinavTarihi)}` : ""].filter(Boolean).join(" · "),
    ek.dogrula?.length ? `Başvurmadan kontrol et: ${ek.dogrula.join(", ")}` : "",
  ].filter(Boolean);
}

function kacis(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The model's reason, cut for an e-mail read on a phone: the first sentence, at
 * most ~220 characters (the median reason was 436 characters; the full text stays
 * on the site).
 */
function kisaGerekce(g: string | null): string {
  const metin = (g ?? "").trim().replace(/\s+/g, " ");
  // A sentence ends at . ! ? before a capital, unless the word before is a number or an
  // abbreviation ("2. grup", "T.C.", "Dr.", "vb.")
  let son = -1;
  const bitis = /[.!?](?= [A-ZÇĞİÖŞÜ])/g;
  for (let m = bitis.exec(metin); m; m = bitis.exec(metin)) {
    const onceki = metin.slice(0, m.index).split(" ").pop() ?? "";
    if (/^\d+$/.test(onceki) || onceki.length <= 3 || /\./.test(onceki)) continue;
    son = m.index + 1;
    break;
  }
  const ilk = son > 0 ? metin.slice(0, son) : metin;
  return ilk.length <= 220 ? ilk : `${ilk.slice(0, 217).replace(/\s+\S*$/, "")}…`;
}

/** "12 Ara" ("8 Oca 2027" outside this year) */
const kisaTarih = (gun: string) =>
  new Date(`${gun.slice(0, 10)}T12:00:00Z`).toLocaleDateString("tr-TR", {
    day: "numeric",
    month: "short",
    ...(gun.slice(0, 4) !== turkiyeGunu().slice(0, 4) ? { year: "numeric" as const } : {}),
    timeZone: "UTC",
  });

/** Earliest deadline still ahead among the ads, as " · en yakın son gün 12 Ara"; empty when none has one */
function enYakinSonGun(liste: EslesmeSatiri[]): string {
  const gunler = liste
    .map((e) => sonu(e.kariyer_ilanlar)?.slice(0, 10))
    .filter((g): g is string => !!g && (kalanGun(g) ?? -1) >= 0)
    .sort();
  return gunler.length ? ` · en yakın son gün ${kisaTarih(gunler[0])}` : "";
}

const SITE_BAGLANTISI = () =>
  `<p style="margin-top:4px;font-size:13px"><a href="${kacis(SITE)}/kariyer" style="color:#1d4ed8">Bütün ilanları sitede gör</a></p>`;

function ilanHtml(e: EslesmeSatiri): string {
  const i = e.kariyer_ilanlar!;
  const alt = [i.sirket, i.sehir].filter(Boolean).join(" · ");
  return `
    <div style="margin:0 0 22px;padding:0 0 18px;border-bottom:1px solid #e5e7eb">
      <div style="font-size:17px;font-weight:600;color:#111">
        ${i.url ? `<a href="${kacis(i.url)}" style="color:#1d4ed8;text-decoration:none">${kacis(i.baslik)}</a>` : kacis(i.baslik)}
      </div>
      ${alt ? `<div style="color:#6b7280;font-size:14px;margin-top:2px">${kacis(alt)}</div>` : ""}
      ${ekSatirlari(e)
        .map((s, n) => `<div style="margin-top:${n ? 2 : 6}px;font-size:14px;color:${n ? "#374151" : "#166534"};${n ? "" : "font-weight:600;"}">${kacis(s)}</div>`)
        .join("")}
      <div style="margin-top:8px;font-size:15px;color:#111">${kacis(kisaGerekce(e.gerekce))}</div>
      ${e.uyusan.length ? `<div style="margin-top:6px;font-size:13px;color:#166534">+ ${kacis(e.uyusan.join(", "))}</div>` : ""}
      ${e.uyusmayan.length ? `<div style="font-size:13px;color:#991b1b">− ${kacis(e.uyusmayan.join(", "))}</div>` : ""}
      ${e.uyarilar?.length ? `<div style="margin-top:6px;font-size:13px;font-weight:600;color:#b91c1c">⚠ Dikkat: ${kacis(e.uyarilar.join(", "))}</div>` : ""}
      ${sonBasvuruSatiri(sonu(i))}
      <div style="margin-top:6px;font-size:12px;color:#9ca3af">uygunluk ${e.puan}/100 · ${kacis(kaynakEtiketi(i.kaynak))}${e.ayrica?.length ? ` · ayrıca: ${kacis(e.ayrica.join(", "))}` : ""}</div>
    </div>`;
}

/** Kamu ilanında hayati: 2 gün kalmışla 15 gün kalmış aynı görünmesin. 3 gün ve altı kırmızı. */
function sonBasvuruSatiri(sonBasvuru: string | null): string {
  const metin = sonBasvuruMetni(sonBasvuru);
  if (!metin) return "";
  const kalan = kalanGun(sonBasvuru) ?? 99;
  const renk = kalan <= 3 ? "#b91c1c" : "#6b7280";
  const agirlik = kalan <= 3 ? "font-weight:600;" : "";
  return `<div style="margin-top:6px;font-size:13px;${agirlik}color:${renk}">${kacis(metin)}</div>`;
}

const AYRAC = "\n\n---\n\n";

function ilanMetin(e: EslesmeSatiri): string {
  const i = e.kariyer_ilanlar!;
  return [
    i.baslik,
    [i.sirket, i.sehir].filter(Boolean).join(" · "),
    ...ekSatirlari(e),
    kisaGerekce(e.gerekce),
    e.uyarilar?.length ? `DİKKAT: ${e.uyarilar.join(", ")}` : "",
    sonBasvuruMetni(sonu(i)) ?? "",
    i.url ?? "",
    `uygunluk ${e.puan}/100${e.ayrica?.length ? ` · ayrıca: ${e.ayrica.join(", ")}` : ""}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Sources that carry public-sector hiring; listed first in the evening digest */
const KAMU_KAYNAKLARI = new Set(["ilangov", "kamuilan", "yerelyonetim", "kariyerkapisi", "iskurkamu", "iskurkurumdisi", "adalet", "osym", "pomem"]);

const sarmala = (icerik: string) =>
  `<div style="font-family:system-ui,sans-serif;max-width:560px">${icerik}</div>`;

async function bekleyenler(db: SupabaseClient, karar: "bildir" | "ozet"): Promise<EslesmeSatiri[]> {
  const { data, error } = await db
    .from("kariyer_eslesmeler")
    .select("ilan_id, puan, gerekce, uyusan, uyusmayan, risk, uyarilar, olcum, kariyer_ilanlar!inner(baslik, sirket, sehir, url, kaynak, son_basvuru, bit:ham->>bitTarih)")
    // A digest can wait up to a day; by then a Careerjet ad may be gone (dead link)
    .is("kariyer_ilanlar.kaldirildi", null)
    // Public-sector ads only: matches left over from the private job boards are never mailed
    .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
    .eq("karar", karar)
    .is("bildirildi", null)
    // An ad scored without its text is not mailed, as it is not listed on the site (user
    // decision, 15.12.2026; worker/degerlendir.ts okunmadanMi writes olcum.okunmadan). It
    // waits unstamped: the first verdict on its text drops the key and the ad goes out with
    // that score. An "or", because a bare "neq" would also drop every row without the key.
    .or("olcum->>okunmadan.is.null,olcum->>okunmadan.neq.true")
    .order("puan", { ascending: false })
    .limit(30);
  if (error) throw new Error(`bekleyen eşleşmeler okunamadı: ${error.message}`);
  return (data ?? []).map((r) => ({
    ...r,
    kariyer_ilanlar: ilanSatiri(r.kariyer_ilanlar),
  })) as EslesmeSatiri[];
}

async function isaretle(db: SupabaseClient, ids: string[], zaman: string | null = new Date().toISOString()) {
  if (!ids.length) return;
  const { error } = await db.from("kariyer_eslesmeler").update({ bildirildi: zaman }).in("ilan_id", ids);
  if (error) throw new Error(`bildirildi işaretlenemedi: ${error.message}`);
}

/**
 * Önce işaretle, sonra gönder; gönderim düşerse işareti geri al. Tersi
 * (gönder, sonra işaretle) işaretleme düşünce aynı e-postayı her koşuda
 * yeniden yolluyordu (denetim bulgusu). Geri alma da düşerse ilan bildirilmemiş
 * ama işaretli kalır — çift e-postadan daha kabul edilebilir, loga düşer.
 */
async function isaretleyipGonder(db: SupabaseClient, ids: string[], gonderim: () => Promise<void>, log: (m: string) => void) {
  await isaretle(db, ids);
  try {
    await gonderim();
  } catch (e) {
    await isaretle(db, ids, null).catch((h) => log(`UYARI: gönderilemeyen ${ids.length} ilanın işareti geri alınamadı: ${(h as Error).message}`));
    throw e;
  }
}

// --- Copies of one announcement ---------------------------------------------------
//
// The same intake comes from up to four official sites (lib/kariyer.ts duyuruGruplari).
// It is mailed once: a copy whose announcement already went out is marked as notified
// without sending, and of several copies waiting together only the best-scored one is
// sent, naming the other sites. Every copy stays on the site.

interface KopyaAdayi extends DuyuruBilgisi {
  id: string;
  /** The copy's deadline with its closing hour when it knows one */
  son: string | null;
  bildirildi: string | null;
  karar: string | null;
  /** null when the ad left its source (the link is dead) */
  url: string | null;
}

/** Row cap of the copy lookups; reaching it means the result may be cut */
const KOPYA_SINIRI = 1000;

/** Stored public ads sharing a deadline day with the waiting ones, with their notified stamp */
async function kopyaAdaylari(db: SupabaseClient, liste: EslesmeSatiri[]): Promise<KopyaAdayi[]> {
  const gunler = [...new Set(liste.map((e) => e.kariyer_ilanlar?.son_basvuru?.slice(0, 10)).filter((g): g is string => !!g))];
  if (!gunler.length) return [];
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select("id, kaynak, baslik, sirket, son_basvuru, url, kaldirildi, bit:ham->>bitTarih, kariyer_eslesmeler(bildirildi, karar)")
    .in("son_basvuru", gunler)
    .not("kaynak", "in", OZEL_KAYNAK_LISTESI)
    .neq("kaynak", "iskur")
    .order("gorulme", { ascending: true })
    .limit(KOPYA_SINIRI);
  if (error) throw new Error(`kopya adayları okunamadı: ${error.message}`);
  // A cut list could hide an institution's other call that day: fail open (send everything)
  if ((data ?? []).length >= KOPYA_SINIRI) throw new Error(`kopya adayları ${KOPYA_SINIRI} satırı aştı`);
  return (data ?? []).map((r) => {
    const e = (Array.isArray(r.kariyer_eslesmeler) ? r.kariyer_eslesmeler[0] : r.kariyer_eslesmeler) as { bildirildi: string | null; karar: string | null } | null;
    return { id: r.id, kaynak: r.kaynak, baslik: r.baslik, sirket: r.sirket, son_basvuru: r.son_basvuru, son: sonBasvuruAni(r.son_basvuru, r.bit), bildirildi: e?.bildirildi ?? null, karar: e?.karar ?? null, url: r.kaldirildi ? null : r.url };
  });
}

/**
 * Ids of stored ads with a deadline on these days whose text was not read (lib/kariyer.ts
 * METINSIZ_KOSULU): ids only, the texts can be very long. Such a copy was scored from its
 * title and never stands for a group over a copy whose text was read.
 */
async function metinsizIlanlar(db: SupabaseClient, gunler: string[]): Promise<Set<string>> {
  if (!gunler.length) return new Set();
  const { data, error } = await db.from("kariyer_ilanlar").select("id").in("son_basvuru", gunler).or(METINSIZ_KOSULU).limit(KOPYA_SINIRI);
  if (error) throw new Error(`metni okunmamış ilanlar okunamadı: ${error.message}`);
  // A cut set would count a title-only copy as read: callers fall back to the old order
  if ((data ?? []).length >= KOPYA_SINIRI) throw new Error(`metni okunmamış ilanlar ${KOPYA_SINIRI} satırı aştı`);
  return new Set((data ?? []).map((r) => r.id as string));
}

/**
 * Splits the waiting ads into the ones to send and two kinds of copies left out:
 *   - `oncedenGiden`: the announcement already went out through another copy on an
 *     earlier run; marked here at once (the mail they duplicate exists).
 *   - `eslik`: a better copy of the same announcement is in this batch; the caller
 *     marks them TOGETHER with the batch (isaretleyipGonder), so a failed send rolls
 *     them back as well and nothing is lost.
 * Kept ads get `ayrica`. Suppression is careful because a lost mail cannot be undone:
 * a copy marked by the trial-source filter (sessiz) was never mailed and does not count,
 * and when one institution has more than one call on that deadline day nothing of it is
 * suppressed (a generic title could otherwise stand in for another call), unless the calls
 * are told apart by disjoint roles in every title (lib/kariyer.ts baskaCagriKarisabilir). A failed
 * lookup sends everything: a repeat beats a miss.
 */
async function kopyalariAyikla(
  db: SupabaseClient,
  liste: EslesmeSatiri[],
  sessiz: Set<string>,
  log: (m: string) => void
): Promise<{ liste: EslesmeSatiri[]; eslik: string[] }> {
  let adaylar: KopyaAdayi[];
  try {
    adaylar = await kopyaAdaylari(db, liste);
  } catch (e) {
    log(`UYARI: ${(e as Error).message}; kopyalar ayıklanmadan gönderiliyor`);
    return { liste, eslik: [] };
  }
  // Only the order of the copies depends on it: a failed lookup keeps the score order
  const metinsiz = await metinsizIlanlar(db, [...new Set(adaylar.map((a) => a.son_basvuru?.slice(0, 10)).filter((g): g is string => !!g))]).catch((e) => {
    log(`UYARI: ${(e as Error).message}; kopyalar yalnız puana göre sıralanıyor`);
    return new Set<string>();
  });
  const bekleyen = new Map(liste.map((e) => [e.ilan_id, e]));
  const gruplar = duyuruGruplari(adaylar, (a) => a);
  const oncedenGiden: string[] = [];
  const eslik: string[] = [];
  for (const g of gruplar) {
    if (g.length < 2) continue;
    const bu = g.filter((a) => bekleyen.has(a.id));
    if (!bu.length) continue;
    // Another group of the same institution and day = several calls that day: hands off,
    // unless every title names a role and the calls' roles are disjoint (as kopyalariBul)
    if (baskaCagriKarisabilir(gruplar, g, (a) => a)) continue;
    // An ad lifted to a strong match on re-scoring (olcum.yukseldi) is news even though a
    // weaker mail about the announcement went out before. Not when another copy already
    // went out as a strong match: a scanned copy's text read a day later lifts it too.
    const yukselen = bu.some((a) => yukseldiMi(bekleyen.get(a.id)!));
    const gonderilmis = g.some((a) => a.bildirildi && !bekleyen.has(a.id) && !sessiz.has(a.kaynak) && (!yukselen || a.karar === "bildir"));
    // Best copy first: one whose text was read before a title-only one, then the highest
    // score, then the one seen first (stable)
    const sirali = [...bu].sort(
      (a, b) => Number(metinsiz.has(a.id)) - Number(metinsiz.has(b.id)) || bekleyen.get(b.id)!.puan - bekleyen.get(a.id)!.puan
    );
    const kalan = gonderilmis ? null : sirali[0];
    for (const a of sirali) if (a !== kalan) (gonderilmis ? oncedenGiden : eslik).push(a.id);
    if (kalan) {
      // The best-scored copy is sent; its link opens the site that serves her best
      const acilan = acilacakKopya(g.filter((a) => !sessiz.has(a.kaynak))) ?? kalan;
      const e = bekleyen.get(kalan.id)!;
      // Only the Kariyer Kapısı copy knows the closing hour: the group's earliest deadline is sent
      if (e.kariyer_ilanlar) e.kariyer_ilanlar = { ...e.kariyer_ilanlar, son: g.reduce<string | null>((s, a) => erkenSon(s, a.son), e.kariyer_ilanlar.son ?? null) };
      if (e.kariyer_ilanlar && acilan.url) e.kariyer_ilanlar = { ...e.kariyer_ilanlar, kaynak: acilan.kaynak, url: acilan.url };
      const etiketler = [
        ...new Set(g.filter((a) => a.id !== acilan.id && a.kaynak !== acilan.kaynak && !sessiz.has(a.kaynak)).map((a) => kaynakEtiketi(a.kaynak))),
      ];
      if (etiketler.length) bekleyen.get(kalan.id)!.ayrica = etiketler;
    }
  }
  if (oncedenGiden.length) {
    await isaretle(db, oncedenGiden);
    log(`${oncedenGiden.length} ilan daha önce gönderilen bir duyurunun başka sitedeki kopyası, ikinci kez gönderilmedi`);
  }
  if (eslik.length) log(`${eslik.length} ilan bu gönderimdeki bir ilanın başka sitedeki kopyası, onunla birlikte işaretlenecek`);
  const disarida = new Set([...oncedenGiden, ...eslik]);
  return { liste: liste.filter((e) => !disarida.has(e.ilan_id)), eslik };
}

// --- İŞKUR flood in the digest --------------------------------------------------------
//
// İŞKUR's "Kamu" workplace search returns one vacancy per office: on some evenings most
// of the digest was "Büro Memuru (Genel)" from a dozen provinces (measured: 50 of 76
// public 50-74 ads in 30 days). Three or more with one title become a single block
// listing the places; nothing is dropped.

type OzetParcasi = { tur: "ilan"; e: EslesmeSatiri } | { tur: "iskur"; baslik: string; ilanlar: EslesmeSatiri[] };

/** "Büro Memuru (Genel) (ELAZIĞ MERKEZ)" -> "Büro Memuru (Genel)": the last bracket is the office */
const iskurUnvani = (baslik: string) => baslik.replace(/\s*\([^()]*\)\s*$/, "").trim() || baslik;

function ozetParcalari(liste: EslesmeSatiri[]): OzetParcasi[] {
  const iskur = new Map<string, EslesmeSatiri[]>();
  for (const e of liste) {
    if (e.kariyer_ilanlar?.kaynak !== "iskur") continue;
    const k = sadelestir(iskurUnvani(e.kariyer_ilanlar.baslik));
    iskur.set(k, [...(iskur.get(k) ?? []), e]);
  }
  const parcalar: OzetParcasi[] = [];
  const islenen = new Set<string>();
  for (const e of liste) {
    if (e.kariyer_ilanlar?.kaynak === "iskur") {
      const k = sadelestir(iskurUnvani(e.kariyer_ilanlar.baslik));
      const grup = iskur.get(k)!;
      if (grup.length >= 3) {
        if (!islenen.has(k)) parcalar.push({ tur: "iskur", baslik: iskurUnvani(grup[0].kariyer_ilanlar!.baslik), ilanlar: grup });
        islenen.add(k);
        continue;
      }
    }
    parcalar.push({ tur: "ilan", e });
  }
  return parcalar;
}

/** Where an İŞKUR vacancy is: its city field, else the bracket the title ends with */
const iskurYeri = (e: EslesmeSatiri) => e.kariyer_ilanlar?.sehir || e.kariyer_ilanlar?.baslik.match(/\(([^()]*)\)\s*$/)?.[1] || "?";

function iskurGrubuHtml(baslik: string, ilanlar: EslesmeSatiri[]): string {
  const enYuksek = Math.max(...ilanlar.map((e) => e.puan));
  return `
    <div style="margin:0 0 22px;padding:0 0 18px;border-bottom:1px solid #e5e7eb">
      <div style="font-size:17px;font-weight:600;color:#111">${kacis(baslik)} · ${ilanlar.length} yerde</div>
      <div style="color:#6b7280;font-size:14px;margin-top:2px">İŞKUR, kamu işyerleri · en yüksek uygunluk ${enYuksek}/100</div>
      <div style="margin-top:8px;font-size:14px;line-height:22px">
        ${ilanlar
          .map((e) => {
            const yer = kacis(iskurYeri(e));
            const url = e.kariyer_ilanlar?.url;
            return url ? `<a href="${kacis(url)}" style="color:#1d4ed8;text-decoration:none">${yer}</a> (${e.puan})` : `${yer} (${e.puan})`;
          })
          .join(" · ")}
      </div>
    </div>`;
}

function iskurGrubuMetin(baslik: string, ilanlar: EslesmeSatiri[]): string {
  return [`${baslik} · ${ilanlar.length} yerde (İŞKUR, kamu işyerleri)`, ...ilanlar.map((e) => `- ${iskurYeri(e)} (${e.puan})${e.kariyer_ilanlar?.url ? ` ${e.kariyer_ilanlar.url}` : ""}`)].join("\n");
}

// --- Last days ---------------------------------------------------------------------------
//
// A strong match is mailed once; if she could not look that day it closed in silence
// (Bartın, 85, mailed 20.11, closed 05.12 with no word in between). The digest now
// repeats such an ad once, one to three days before its deadline, unless she marked it
// applied or not for her. At most three. The stamp is basvuru_hatirlatma, the column of
// the application follow-up: that reminder only reads rows marked "basvurdu", and a
// row marked later is first reminded 10 days after the mark, long after this stamp.

const SON_GUNLER_EN_AZ_PUAN = 60;
const SON_GUNLER_EN_FAZLA = 3;

interface SonGunSatiri extends EslesmeSatiri {
  karar: string;
  bildirildi: string | null;
  basvuru_durumu: string | null;
  basvuru_hatirlatma: string | null;
  geri_bildirim: string | null;
}

/**
 * Every public ad closing in one to three days, read whole and judged per announcement
 * (copies grouped): a group is skipped if she marked ANY copy applied or "not for me", or
 * any copy was already reminded, because the site shows one card for the group and her
 * mark lands on that one copy. A group qualifies when it was mailed before today (not
 * minutes ago in this same run) through a source that is really mailed (not a trial
 * source), and its best copy is a bildir/ozet match of 60 or more. When a title-only copy is
 * grouped with copies whose text was read, the read copies decide whether it qualifies and
 * one of them is shown if it can be: a title-only copy's score does not speak over the
 * verdict of the text (MSB uzman erbaş, 13.12.2026). Only when the grouping is unambiguous
 * (lib/kariyer.ts okunanKopyaSozSahibiMi, the same rule as the site's cards) and only read
 * copies whose verdict is about the text (okunanKararVerebilirMi): a reminder lost to
 * another call's verdict cannot be sent later.
 */
async function sonGunler(db: SupabaseClient, sessiz: Set<string>): Promise<{ secilen: EslesmeSatiri[]; damga: string[] }> {
  const bugun = turkiyeGunu();
  const bugunBasi = Date.parse(`${bugun}T00:00:00+03:00`);
  const { data, error } = await db
    .from("kariyer_eslesmeler")
    .select(
      "ilan_id, puan, karar, gerekce, uyusan, uyusmayan, risk, uyarilar, bildirildi, basvuru_durumu, basvuru_hatirlatma, geri_bildirim, kariyer_ilanlar!inner(baslik, sirket, sehir, url, kaynak, son_basvuru, bit:ham->>bitTarih)"
    )
    .is("kariyer_ilanlar.kaldirildi", null)
    .not("kariyer_ilanlar.kaynak", "in", OZEL_KAYNAK_LISTESI)
    .or(ISKUR_KAMU_KOSULU, { referencedTable: "kariyer_ilanlar" })
    .gte("kariyer_ilanlar.son_basvuru", gunEkle(bugun, 1))
    .lte("kariyer_ilanlar.son_basvuru", gunEkle(bugun, 3))
    .order("puan", { ascending: false })
    .limit(500);
  if (error) throw new Error(`son günler okunamadı: ${error.message}`);
  const liste = (data ?? []).map((r) => ({
    ...r,
    kariyer_ilanlar: ilanSatiri(r.kariyer_ilanlar),
  })) as SonGunSatiri[];
  const secilen: EslesmeSatiri[] = [];
  const damga: string[] = [];
  // A failed lookup counts every copy as read, as before
  const metinsiz = await metinsizIlanlar(db, [...new Set(liste.map((e) => e.kariyer_ilanlar?.son_basvuru?.slice(0, 10)).filter((g): g is string => !!g))]).catch(
    () => new Set<string>()
  );
  const bilgi = (e: SonGunSatiri) => e.kariyer_ilanlar!;
  const gruplar = duyuruGruplari(liste, bilgi);
  for (const g of gruplar) {
    if (secilen.length >= SON_GUNLER_EN_FAZLA) break;
    if (g.some((e) => e.basvuru_durumu || e.geri_bildirim === "ilgilenmedim" || e.basvuru_hatirlatma)) continue;
    const gonderildi = g.some(
      (e) => e.bildirildi && Date.parse(e.bildirildi) < bugunBasi && !sessiz.has(e.kariyer_ilanlar?.kaynak ?? "") && (e.karar === "bildir" || e.karar === "ozet")
    );
    // Rows come sorted by score, so the first qualifying copy is the best one. When a copy's
    // text was read, the read copies decide (a trial source's verdict counts too; only its
    // row is not mailed) and a read copy is preferred as the one shown
    const nitelikli = (e: SonGunSatiri) => (e.karar === "bildir" || e.karar === "ozet") && e.puan >= SON_GUNLER_EN_AZ_PUAN;
    const gonderilebilir = (e: SonGunSatiri) => nitelikli(e) && !sessiz.has(e.kariyer_ilanlar?.kaynak ?? "");
    const metinsizKopyalar = g.filter((e) => metinsiz.has(e.ilan_id));
    const okunan = g.filter(
      (e) => !metinsiz.has(e.ilan_id) && okunanKararVerebilirMi({ gerekce: e.gerekce, kaynak: e.kariyer_ilanlar?.kaynak ?? "", baslik: e.kariyer_ilanlar?.baslik ?? "" })
    );
    const okunanKarar = okunanKopyaSozSahibiMi(gruplar, g, okunan, metinsizKopyalar, bilgi);
    if (okunanKarar && !okunan.some(nitelikli)) continue;
    const en = (okunanKarar ? okunan.find(gonderilebilir) : undefined) ?? g.find(gonderilebilir);
    if (!gonderildi || !en) continue;
    const acilan = acilacakKopya(g.flatMap((e) => (e.kariyer_ilanlar && !sessiz.has(e.kariyer_ilanlar.kaynak) ? [e.kariyer_ilanlar] : [])));
    // The earliest closing among the copies (only one of them may know the hour)
    const son = g.reduce<string | null>((s, e) => erkenSon(s, e.kariyer_ilanlar?.son), null);
    secilen.push(
      en.kariyer_ilanlar
        ? { ...en, kariyer_ilanlar: { ...en.kariyer_ilanlar, son, ...(acilan ? { kaynak: acilan.kaynak, url: acilan.url } : {}) } }
        : en
    );
    // The stamp goes on every copy so none comes back tomorrow
    damga.push(...g.map((e) => e.ilan_id));
  }
  return { secilen, damga };
}

function sonGunlerHtml(liste: EslesmeSatiri[]): string {
  return `
    <div style="margin:0 0 22px;padding:14px 16px;border-radius:12px;background:#fef2f2;border:1px solid #fecaca">
      <div style="font-size:15px;font-weight:600;color:#991b1b">Son günler</div>
      <div style="font-size:13px;color:#7f1d1d;margin-top:2px">Bunlar sana uygun görünmüştü; başvurmadıysan süre bitmek üzere.</div>
      ${liste
        .map((e) => {
          const i = e.kariyer_ilanlar!;
          return `<div style="margin-top:10px;font-size:14px;color:#111">
            ${i.url ? `<a href="${kacis(i.url)}" style="color:#1d4ed8;text-decoration:none">${kacis(i.baslik)}</a>` : kacis(i.baslik)}
            <div style="font-size:12.5px;color:#b91c1c">${kacis(sonBasvuruMetni(sonu(i)) ?? "")}</div>
          </div>`;
        })
        .join("")}
    </div>`;
}

function sonGunlerMetin(liste: EslesmeSatiri[]): string {
  return ["SON GÜNLER — başvurmadıysan süre bitmek üzere:", ...liste.map((e) => `- ${e.kariyer_ilanlar!.baslik} — ${sonBasvuruMetni(sonu(e.kariyer_ilanlar)) ?? ""}${e.kariyer_ilanlar!.url ? ` ${e.kariyer_ilanlar!.url}` : ""}`)].join("\n");
}

/** Bekleyen bildirimleri gönderir, gönderilen ilan sayısını döndürür. */
export async function bildirimleriGonder(
  db: SupabaseClient,
  adres: string,
  log: (m: string) => void
): Promise<number> {
  let gonderilen = 0;

  // Süresi geçmiş ilan bildirilmez; "bildirildi" işaretlenir ki bir daha bakılmasın
  const gecmisleriAyikla = async (liste: EslesmeSatiri[]) => {
    const gecmis = liste.filter((e) => (kalanGun(sonu(e.kariyer_ilanlar)) ?? 0) < 0);
    if (gecmis.length) {
      await isaretle(db, gecmis.map((e) => e.ilan_id));
      log(`${gecmis.length} ilanın son başvurusu geçmiş, bildirilmedi`);
    }
    return liste.filter((e) => !gecmis.includes(e));
  };

  // Sources still on trial (SESSIZ_KAYNAKLAR=kamuilan,yerelyonetim) are collected,
  // scored and shown on the site, but never emailed: their matches are marked as
  // notified without sending, so switching a source back on later does not flood
  // the inbox with its backlog.
  const sessiz = new Set((process.env.SESSIZ_KAYNAKLAR ?? "").split(",").map((k) => k.trim()).filter(Boolean));
  const sessizleriAyikla = async (liste: EslesmeSatiri[]) => {
    const atlanan = liste.filter((e) => sessiz.has(e.kariyer_ilanlar?.kaynak ?? ""));
    if (atlanan.length) {
      await isaretle(db, atlanan.map((e) => e.ilan_id));
      log(`${atlanan.length} ilan deneme aşamasındaki kaynaktan, e-posta gönderilmedi`);
    }
    return liste.filter((e) => !atlanan.includes(e));
  };

  // Güçlü eşleşmeler — hemen, tek e-postada
  const { liste: gucluHam, eslik: gucluEslik } = await kopyalariAyikla(
    db,
    await gecmisleriAyikla(await sessizleriAyikla((await bekleyenler(db, "bildir")).filter((e) => e.kariyer_ilanlar))),
    sessiz,
    log
  );
  // Once more, now that the copies gave their closing hour: an ad past it is not mailed
  const guclu = await gecmisleriAyikla(gucluHam);
  if (guclu.length) {
    // The deadline is in the subject: on a phone it is all she sees before opening
    const ilk = guclu[0].kariyer_ilanlar!;
    // "Gelir İdaresi Başkanlığı · Tekniker (Bilgisayar) · son gün 9 Ara" when the post that fits is known
    const kadro = ekOku(guclu[0]).uygunKadro?.split(" · ")[0];
    const konuBasligi = kadro && ilk.sirket ? `${ilk.sirket} · ${kadro}` : ilk.baslik;
    const ilkSon = sonu(ilk);
    const ilkSaat = sonSaati(ilkSon);
    const konu =
      guclu.length === 1
        ? `${konuBasligi}${ilkSon && (kalanGun(ilkSon) ?? -1) >= 0 ? ` · son gün ${kisaTarih(ilkSon)}${ilkSaat ? ` ${ilkSaat}` : ""}` : ""}`
        : `${guclu.length} yeni iş ilanı sana uygun görünüyor${enYakinSonGun(guclu)}`;
    await isaretleyipGonder(
      db,
      [...guclu.map((e) => e.ilan_id), ...gucluEslik],
      () => gonder(adres, konu, [...guclu.map(ilanMetin), `${SITE}/kariyer`].join(AYRAC), sarmala(guclu.map(ilanHtml).join("") + SITE_BAGLANTISI())),
      log
    );
    gonderilen += guclu.length;
    log(`güçlü eşleşme e-postası: ${guclu.length} ilan`);
  }

  // Akşam özeti — 18'den sonra, bugün gitmediyse. Bölümleri: KPSS tercih satırı, son
  // günler, bakmaya değer ilanlar, başvuru takibi; hepsi boşsa gitmez.
  if (turkiyeSaati() >= OZET_SAATI && !(await bugunOzetGittiMi(db))) {
    const { liste: ozetHam, eslik: ozetEslik } = await kopyalariAyikla(
      db,
      await gecmisleriAyikla(await sessizleriAyikla((await bekleyenler(db, "ozet")).filter((e) => e.kariyer_ilanlar))),
      sessiz,
      log
    );
    // As above: the closing hour may have come from a copy
    const ozet = await gecmisleriAyikla(ozetHam);
    // Public-sector ads first (stable sort keeps the score order inside each group): the
    // user wants memurluk above all, and they were buried among private office ads.
    const kamuMu = (e: EslesmeSatiri) => (KAMU_KAYNAKLARI.has(e.kariyer_ilanlar?.kaynak ?? "") ? 1 : 0);
    ozet.sort((a, b) => kamuMu(b) - kamuMu(a));
    const parcalar = ozetParcalari(ozet);
    const takip = await takipBekleyenler(db);
    const kpss = await kpssHatirlatmasi(db).catch((e) => {
      log(`KPSS tercih hatırlatması okunamadı: ${(e as Error).message}`);
      return null;
    });
    const sonGun = await sonGunler(db, sessiz).catch((e) => {
      log(`UYARI: ${(e as Error).message}`);
      return { secilen: [] as EslesmeSatiri[], damga: [] as string[] };
    });
    if (ozet.length || takip.length || kpss || sonGun.secilen.length) {
      const ilanKonusu = ozet.length
        ? `Bugünün özeti: bakmaya değer ${parcalar.length} ilan${enYakinSonGun(ozet)}${takip.length ? ` · ${takip.length} başvuru takibi` : ""}`
        : sonGun.secilen.length
          ? `Son günler: ${sonGun.secilen.length} ilanın süresi bitiyor`
          : takip.length
            ? `Başvuru takibi: ${takip.length} ilana cevap bekliyorsun`
            : "";
      // The preference window is the more time-critical news, so it leads the subject
      const konu = kpss ? [kpss.konu, ozet.length ? `${parcalar.length} ilan` : ""].filter(Boolean).join(" · ") : ilanKonusu;
      const parcaMetin = (p: OzetParcasi) => (p.tur === "ilan" ? ilanMetin(p.e) : iskurGrubuMetin(p.baslik, p.ilanlar));
      const parcaHtml = (p: OzetParcasi) => (p.tur === "ilan" ? ilanHtml(p.e) : iskurGrubuHtml(p.baslik, p.ilanlar));
      const metin = [
        ...(kpss ? [kpss.metin] : []),
        ...(sonGun.secilen.length ? [sonGunlerMetin(sonGun.secilen)] : []),
        ...parcalar.map(parcaMetin),
        ...(takip.length ? [takipMetin(takip)] : []),
        `${SITE}/kariyer`,
      ].join(AYRAC);
      const html = sarmala(
        (kpss ? kpss.html : "") +
          (sonGun.secilen.length ? sonGunlerHtml(sonGun.secilen) : "") +
          (ozet.length
            ? `<p style="color:#6b7280;font-size:14px">Bunlar güçlü eşleşme değil ama bakmaya değer olabilir.</p>` + parcalar.map(parcaHtml).join("")
            : "") +
          (takip.length ? takipHtml(takip) : "") +
          SITE_BAGLANTISI()
      );
      // Önce ilanlar işaretlenir (gönderim düşerse geri alınır); hatırlatma damgaları gönderim sonrası
      await isaretleyipGonder(db, [...ozet.map((e) => e.ilan_id), ...ozetEslik], () => gonder(adres, konu, metin, html), log);
      const damgalanacak = [...takip.map((t) => t.ilan_id), ...sonGun.damga];
      if (damgalanacak.length) {
        const { error } = await db
          .from("kariyer_eslesmeler")
          .update({ basvuru_hatirlatma: new Date().toISOString() })
          .in("ilan_id", damgalanacak);
        if (error) log(`UYARI: hatırlatma damgası yazılamadı: ${error.message}`);
      }
      await db.from("kariyer_taramalar").insert({ kaynak: "ozet", bitis: new Date().toISOString(), bulunan: ozet.length, yeni: ozet.length });
      gonderilen += ozet.length;
      log(
        `akşam özeti: ${ozet.length} ilan (${parcalar.length} satır), ${sonGun.secilen.length} son gün, ${takip.length} takip hatırlatması` +
          (kpss ? `, KPSS: ${kpss.konu}` : "")
      );
    }
  }

  return gonderilen;
}

// --- KPSS preference window -----------------------------------------------------
//
// Two lines in the evening digest per placement round, no new kind of e-mail:
//   - the evening the round's guide is loaded (Tercih Rehberi has it from then on)
//   - the evening before the last preference day, with the fee warning: the guide
//     (KPSS-2026/1, "Genel Bilgiler") says preferences of a candidate who has not
//     paid the placement fee are void.
// The digest goes once a day, so a day-based condition needs no stamp. No counts
// of open posts: the user must never be told "none for you" (Tercih Rehberi rule).

const SITE = process.env.KARIYER_SITE_URL || "https://www.ablamablam.com";

const gunEkle = (gun: string, n: number) => new Date(Date.parse(`${gun}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** "2026-12-24" -> "24 Aralık" */
const gunAy = (gun: string) => new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${gun}T00:00:00Z`));

interface KpssHatirlatmasi {
  konu: string;
  metin: string;
  html: string;
}

/**
 * `yeniYuklendi`: the round was loaded after the previous digest went out. Compared
 * with the digest time rather than the calendar day, so a guide loaded after
 * tonight's digest is announced in tomorrow's instead of never.
 */
export function kpssHatirlatmaMetni(
  donem: string,
  bas: string | null,
  bit: string | null,
  yeniYuklendi: boolean,
  bugun: string
): { tur: "acildi" | "songun"; konu: string; satirlar: string[] } | null {
  if (bit && bugun > bit) return null;
  const rehber = `${SITE}/kariyer/tercih`;
  const ucret = "Tercihlerini onayladıktan sonra yerleştirme ücretini yatırmayı unutma; ücret yatırılmazsa tercihler geçersiz sayılıyor.";
  if (bit && gunEkle(bugun, 1) === bit) {
    return {
      tur: "songun",
      konu: `KPSS-${donem} tercihleri yarın bitiyor`,
      satirlar: [
        `KPSS-${donem} tercihleri yarın (${gunAy(bit)}) bitiyor.`,
        "Tercih yapacaksan ais.osym.gov.tr'den girip onaylaman gerekiyor.",
        ucret,
        `Tercih Rehberi: ${rehber}`,
      ],
    };
  }
  if (yeniYuklendi) {
    const tarih = bas && bit ? ` Tercihler ${gunAy(bas)} – ${gunAy(bit)} tarihleri arasında ais.osym.gov.tr'den yapılıyor.` : "";
    return {
      tur: "acildi",
      konu: `KPSS-${donem} tercih kılavuzu yayımlandı`,
      satirlar: [
        `ÖSYM KPSS-${donem} tercih kılavuzunu yayımladı.${tarih}`,
        "Kadroları bölümüne ve şartlara göre Tercih Rehberi'nde görebilirsin.",
        ucret,
        `Tercih Rehberi: ${rehber}`,
      ],
    };
  }
  return null;
}

/** The newest stored round's line for tonight's digest, or null */
async function kpssHatirlatmasi(db: SupabaseClient): Promise<KpssHatirlatmasi | null> {
  const { data, error } = await db.from("kpss_tercih").select("donem, yuklendi, bas:veri->>tercihBaslangic, bit:veri->>tercihBitis");
  if (error) throw new Error(error.message);
  const satirlar = (data ?? []) as { donem: string; yuklendi: string | null; bas: string | null; bit: string | null }[];
  const son = satirlar.sort((a, b) => donemSirasi(String(b.donem)) - donemSirasi(String(a.donem)))[0];
  if (!son) return null;
  const gun = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  // Called before tonight's digest is written, so the newest "ozet" row is the previous digest
  const { data: oncekiOzet } = await db
    .from("kariyer_taramalar")
    .select("baslangic")
    .eq("kaynak", "ozet")
    .order("baslangic", { ascending: false })
    .limit(1)
    .maybeSingle();
  const yeniYuklendi = !!son.yuklendi && (!oncekiOzet || Date.parse(son.yuklendi) > Date.parse(oncekiOzet.baslangic));
  const h = kpssHatirlatmaMetni(String(son.donem), gun(son.bas), gun(son.bit), yeniYuklendi, turkiyeGunu());
  if (!h) return null;
  const [ilk, ...diger] = h.satirlar;
  const rehberSatiri = diger.pop()!;
  return {
    konu: h.konu,
    metin: ["KPSS TERCİH", ...h.satirlar].join("\n"),
    html: `
    <div style="margin:0 0 22px;padding:14px 16px;border-radius:12px;background:#eff6ff;border:1px solid #bfdbfe">
      <div style="font-size:15px;font-weight:600;color:#1e3a8a">${kacis(ilk)}</div>
      ${diger.map((s) => `<div style="font-size:14px;color:#1e3a8a;margin-top:6px">${kacis(s)}</div>`).join("")}
      <div style="margin-top:10px;font-size:14px"><a href="${kacis(rehberSatiri.replace(/^Tercih Rehberi: /, ""))}" style="color:#1d4ed8">Tercih Rehberi'ni aç</a></div>
    </div>`,
  };
}

// --- Başvuru takibi -------------------------------------------------------------
//
// Ablam "Başvurdum" dediği ilanlara cevap gelmediyse 10. günden itibaren 7 günde
// bir akşam özetinde hatırlatılır (career-ops'un cadence fikri). Görüşme/olumsuz/
// kabul durumlarında hatırlatma yok. Hatırlatma "başvurunu sor" demek; sistem
// kimseye e-posta yazmaz, ablamın kendisi arar/yazar.

interface TakipSatiri {
  ilan_id: string;
  gun: number;
  baslik: string;
  sirket: string | null;
  url: string | null;
}

async function takipBekleyenler(db: SupabaseClient): Promise<TakipSatiri[]> {
  const { data, error } = await db
    .from("kariyer_eslesmeler")
    .select("ilan_id, basvuru_durumu, basvuru_ts, basvuru_hatirlatma, kariyer_ilanlar(baslik, sirket, url)")
    .eq("basvuru_durumu", "basvurdu")
    .limit(50);
  if (error) {
    // Takip, özetin ikincil parçası; düşerse özet yine gitsin
    console.warn("[kariyer] takip listesi okunamadı:", error.message);
    return [];
  }
  const simdi = new Date();
  return (data ?? [])
    .map((r) => {
      const i = (Array.isArray(r.kariyer_ilanlar) ? r.kariyer_ilanlar[0] : r.kariyer_ilanlar) as { baslik: string; sirket: string | null; url: string | null } | null;
      const gun = takipGerekli(r.basvuru_durumu as BasvuruDurumu, r.basvuru_ts, r.basvuru_hatirlatma, simdi);
      return i && gun !== null ? { ilan_id: r.ilan_id, gun, baslik: i.baslik, sirket: i.sirket, url: i.url } : null;
    })
    .filter((x): x is TakipSatiri => x !== null)
    .sort((a, b) => b.gun - a.gun);
}

function takipHtml(liste: TakipSatiri[]): string {
  return `
    <div style="margin-top:8px;padding:14px 16px;border-radius:12px;background:#fffbeb;border:1px solid #fde68a">
      <div style="font-size:15px;font-weight:600;color:#92400e">Başvuru takibi</div>
      <div style="font-size:13px;color:#78350f;margin-top:2px">Bu başvurulara henüz cevap gelmemiş görünüyor. Kurumu arayıp durumu sorabilir ya da uygulamada durumu güncelleyebilirsin.</div>
      ${liste
        .map(
          (t) => `<div style="margin-top:10px;font-size:14px;color:#111">
            ${t.url ? `<a href="${kacis(t.url)}" style="color:#1d4ed8;text-decoration:none">${kacis(t.baslik)}</a>` : kacis(t.baslik)}
            ${t.sirket ? `<span style="color:#6b7280"> · ${kacis(t.sirket)}</span>` : ""}
            <div style="font-size:12.5px;color:#b45309">${t.gun} gün önce başvurdun, cevap yok</div>
          </div>`
        )
        .join("")}
    </div>`;
}

function takipMetin(liste: TakipSatiri[]): string {
  return ["BAŞVURU TAKİBİ — cevap gelmemiş görünüyor:", ...liste.map((t) => `- ${t.baslik}${t.sirket ? ` · ${t.sirket}` : ""} — ${t.gun} gün önce başvurdun`)].join("\n");
}

/**
 * Technical alert to the developer. Only UYARI_EPOSTA receives these: they carry
 * error text and server commands, and must never reach the user's inbox (the
 * notification address used to be the fallback). Returns false when no address
 * is set; the caller logs that.
 */
export async function gelistiriciyeUyar(konu: string, metin: string): Promise<boolean> {
  const adres = process.env.UYARI_EPOSTA?.trim();
  if (!adres) return false;
  await gonder(adres, konu, metin, `<pre style="font-family:system-ui,sans-serif;white-space:pre-wrap">${kacis(metin)}</pre>`);
  return true;
}

/**
 * A source that "succeeds" with nothing: a changed page makes some adapters report
 * zero rows without throwing, and kirilmaUyarisi never fires. Every public source
 * lists something on every run (14 days, 09.12.2026: lowest counts 8-10), so two
 * empty successful runs in a row alert the developer, exactly once per streak.
 */
export async function sessizSifirUyarisi(db: SupabaseClient, kaynak: string, etiket: string) {
  const { data } = await db
    .from("kariyer_taramalar")
    .select("bulunan, hata, bitis")
    .eq("kaynak", kaynak)
    .not("bitis", "is", null)
    .order("baslangic", { ascending: false })
    .limit(3);
  const s = data ?? [];
  const bos = (r?: { bulunan: number | null; hata: string | null }) => !!r && !r.hata && (r.bulunan ?? 0) === 0;
  if (!(bos(s[0]) && bos(s[1]) && !bos(s[2]))) return;
  const metin =
    `${etiket} (${kaynak}) arka arkaya 2 koşuda hata vermeden 0 ilan döndürdü. Bu kaynak her koşuda bir şey listeliyordu; ` +
    `büyük olasılıkla sayfa yapısı değişti ve okuyucu hiçbir satır bulamıyor.\n\nSistem diğer kaynaklarla çalışmaya devam ediyor.`;
  if (!(await gelistiriciyeUyar(`Ablam Kariyer: ${etiket} 0 ilan döndürüyor`, metin))) {
    console.warn(`[kariyer] UYARI_EPOSTA tanımlı değil; ${kaynak} sessiz sıfır uyarısı gönderilmedi`);
  }
}

/**
 * Bir kaynak arka arkaya 3 koşu düşerse uyarı gönderir — tam üçüncüde, bir
 * kez. Sonrakiler tekrar uyarmaz; kaynak düzelip bir kez başarılı olunca
 * sayaç sıfırlanır. Alıcı yalnızca UYARI_EPOSTA (gelistiriciyeUyar).
 */
export async function kirilmaUyarisi(db: SupabaseClient, kaynak: string, sonHata: string) {
  // Son 4 satır: ilk üçü hatalı VE dördüncüsü hatasız (ya da yok) — yani tam
  // üçüncü ardışık hata. Yalnız son üçe bakınca 4., 5. hatada da uyarıyordu.
  const { data } = await db
    .from("kariyer_taramalar")
    .select("hata")
    .eq("kaynak", kaynak)
    .order("baslangic", { ascending: false })
    .limit(4);
  const satirlar = data ?? [];
  // Only thrown scans count; a finished scan with a partial-failure warning is not a failure
  const ucuncu = satirlar.length >= 3 && satirlar.slice(0, 3).every((r) => taramaDustuMu(r.hata)) && !taramaDustuMu(satirlar[3]?.hata);
  if (!ucuncu) return;

  const metin =
    `${kaynak} kaynağı arka arkaya 3 koşuda hata verdi. Muhtemelen sayfa yapısı değişti.\n\n` +
    `Son hata:\n${sonHata}\n\nSistem diğer kaynaklarla çalışmaya devam ediyor.`;
  if (!(await gelistiriciyeUyar(`Ablam Kariyer: ${kaynak} taraması 3 koşudur düşüyor`, metin))) {
    console.warn(`[kariyer] UYARI_EPOSTA tanımlı değil; ${kaynak} kırılma uyarısı gönderilmedi`);
  }
}

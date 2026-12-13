// İŞKUR toplayıcı — esube.iskur.gov.tr/Istihdam/AcikIsIlanAra.aspx
//
// Girişsiz erişilebiliyor (doğrulandı), ama sayfa eski usul ASP.NET WebForms:
// her arama ve her sayfa geçişi __doPostBack ile ViewState taşıyor. Düz HTTP
// ile taklit etmek kırılgan; gerçek bir tarayıcı sürüyoruz (playwright-core).
//
// Bilinen sınırlar:
// - İşyeri adı giriş yapmadan görünmüyor. Boş bırakıyoruz; parmak izi bu
//   yüzden kaynak+ilan numarasından kuruluyor (lib/kariyer.ts).
// - Detay sayfası yeni pencerede açılıyor; her ilan için bir sekme demek.
//   Yalnızca DAHA ÖNCE GÖRÜLMEMİŞ ilanların detayı açılıyor — eskiler zaten
//   veritabanında.
//
// Sayfa yapısı değişirse burası kırılır. Sessiz kırılmasın diye: seçici
// bulunamayınca hata fırlatılıyor, döngü bunu kariyer_taramalar'a yazıyor ve
// uyarı gönderiyor (bkz. worker/ana.ts).

import { chromium, type Browser, type Page } from "playwright-core";
import { ISKUR_KAMU_ISARETI, type HamIlan } from "../../lib/kariyer";
import { ILAN_MODEL_SINIRI } from "../../lib/kariyer-prompts";

const ARAMA_SAYFASI = "https://esube.iskur.gov.tr/Istihdam/AcikIsIlanAra.aspx";
const DETAY_SAYFASI = "https://esube.iskur.gov.tr/Istihdam/AcikIsIlanDetay.aspx";
const SAYFA_SINIRI = 5; // terim başına en fazla kaç sonuç sayfası (3'tü; kapsam istendi)

// The form's "İşyeri Türü" radio defaults to Özel Sektör, so public-sector
// postings were never seen. Kamu is small enough to read whole with ONE search
// and an empty term (13 ads on a single page, measured 12.11.2026), instead of
// repeating every term against it. The page limit is only a runaway guard:
// 20 pages x 15 rows = 300 ads, far above anything Kamu has shown.
//
// Since 08.12.2026 ONLY the Kamu search runs (user decision: public-sector ads
// only). The per-term Özel Sektör searches were removed from iskurTara; terimTara
// still knows how to run one.
type IsyeriTuru = "Özel" | "Kamu";
const KAMU_RADYOSU = 'input[name="ctl04$IsyeriTuruRadios"][value="kamuRadio"]';
const KAMU_SAYFA_SINIRI = 20;
/** Scorer-visible marker; always the first line of a Kamu ad's description. */
const KAMU_ISARETI = ISKUR_KAMU_ISARETI;
/**
 * Description when the detail page could not be read. "metni okunamadı" is what
 * worker/yenidenoku.ts (OKUNAMADI_NOTU) and lib/kariyer.ts (EKSIK_NOTU) look for.
 */
const DETAY_OKUNAMADI_NOTU =
  "[İlanın metni okunamadı (detay sayfası açılamadı); yalnız başlık biliniyor. Koşullar ilanın aslından doğrulanmalı.]";

export interface IskurSecenekleri {
  /** İŞKUR'un il listesindeki adlar (büyük harf, ör. "İSTANBUL"). Boşsa tüm iller. Her il ayrı arama. */
  iller?: string[];
  /** Kimlikleri bilinen ilanların detayı açılmaz */
  bilinenKimlikler: Set<string>;
  /** Detay açma sınırı — bir koşuda en fazla kaç yeni ilan derinlemesine okunsun */
  detaySiniri?: number;
  log?: (mesaj: string) => void;
}

export interface IskurSonucu {
  ilanlar: HamIlan[];
  /** Kaynakta görülen toplam (bilinenler dahil) */
  gorulen: number;
  /** Some province searches failed while others worked; shown on the scan record (worker/ana.ts) */
  uyari?: string;
}

/**
 * Tarayıcıyı açar. Sıra: TARAYICI_YOLU verilmişse o; Windows/macOS'ta kurulu
 * Chrome (geliştirme); Linux'ta Playwright'ın kendi Chromium'u
 * (`npx playwright-core install --with-deps chromium`, konumu
 * PLAYWRIGHT_BROWSERS_PATH ile sabitleniyor — bkz. deploy/).
 */
export async function tarayiciAc(): Promise<Browser> {
  const yol = process.env.TARAYICI_YOLU;
  const masaustu = process.platform === "win32" || process.platform === "darwin";
  return chromium.launch({
    headless: true,
    ...(yol ? { executablePath: yol } : masaustu ? { channel: "chrome" } : {}),
    args: ["--disable-gpu", "--no-sandbox"],
  });
}

export async function iskurTara(secenekler: IskurSecenekleri): Promise<IskurSonucu> {
  const { iller = [], bilinenKimlikler, detaySiniri = 60 } = secenekler;
  const log = secenekler.log ?? (() => {});
  const tarayici = await tarayiciAc();
  const baglam = await tarayici.newContext({ locale: "tr-TR" });
  const sayfa = await baglam.newPage();

  const toplanan = new Map<string, HamIlan>();
  let gorulen = 0;
  let detayAcilan = 0;
  let uyari: string | undefined;
  /** Ads left for the next run; a Set, as the same ad shows up in every province search */
  const ertelenen = new Set<string>();

  /** Tek terimi (bir ilde) baştan sona tarar. goto geçici ağ hatasında bir kez yeniden denenir. */
  async function terimTara(terim: string, il: string | null, isyeriTuru: IsyeriTuru = "Özel") {
    const kamu = isyeriTuru === "Kamu";
    log(`İŞKUR: ${kamu ? "Kamu ilanları" : `"${terim}"`} aranıyor${il ? ` (${il})` : ""}`);
    await gotoDayanikli(sayfa, ARAMA_SAYFASI);

    const kutu = sayfa.locator('input[name="ctl04$ctlArananMetin2"]');
    await kutu.waitFor({ timeout: 30_000 });
    await kutu.fill(terim);

    if (kamu) {
      // The real input is hidden behind a styled label, hence force. If the
      // radio is gone we must fail loudly: silently searching Özel with an
      // empty term would tag private-sector ads as Kamu.
      const radyo = sayfa.locator(KAMU_RADYOSU);
      await radyo.check({ force: true, timeout: 15_000 });
      if (!(await radyo.isChecked())) throw new Error("Kamu radyosu seçilemedi");
    }

    if (il) {
      // select2 ile giydirilmiş bir <select>; asıl seçeneğe değerle ulaşıyoruz
      const secildi = await sayfa
        .locator('select[name="ctl04$ctlIl"]')
        .selectOption({ label: il })
        .then(() => true)
        .catch(() => false);
      if (!secildi) log(`İŞKUR: il listesinde "${il}" bulunamadı, tüm iller taranıyor`);
    }

    await Promise.all([
      sayfa.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => {}),
      sayfa.locator("#ctl04_ctlAcikIsPageCommand_CommandItem_Search").click(),
    ]);
    // networkidle may time out silently; a results page that never came must not read
    // as "no results". Either rows or the explicit empty-result text has to be there.
    if ((await sonucuBekle(sayfa)) === "bos") {
      log(`İŞKUR: ${kamu ? "Kamu ilanları" : `"${terim}"`} için sonuç yok`);
      return;
    }
    // "… / 4 Sayfaya Git - Toplam Kayıt: 46": lets us tell the last page from a page that did not load
    const toplam = await toplamKayit(sayfa);

    let oncekiIlkKimlik = "";
    let okunan = 0;
    const sayfaSiniri = kamu ? KAMU_SAYFA_SINIRI : SAYFA_SINIRI;
    for (let sayfaNo = 1; sayfaNo <= sayfaSiniri; sayfaNo++) {
      const satirlar = await listeyiOku(sayfa);
      if (!satirlar.length) {
        // Page 1 had rows (sonucuBekle); an empty later page is a failed load, not the end
        if (sayfaNo > 1) throw new Error(`sonuç sayfası ${sayfaNo} boş geldi (${okunan}/${toplam ?? "?"} ilan okunmuştu)`);
        break;
      }
      // Son sayfada "Sonraki" tıklanınca sayfa değişmiyor ama düğme duruyor;
      // aynı listeyi ikinci kez okumamak için ilk kimliği karşılaştırıyoruz.
      if (satirlar[0].kimlik === oncekiIlkKimlik) break;
      oncekiIlkKimlik = satirlar[0].kimlik;
      gorulen += satirlar.length;
      okunan += satirlar.length;

      for (const s of satirlar) {
        if (toplanan.has(s.kimlik) || bilinenKimlikler.has(s.kimlik)) continue;
        const ilan: HamIlan = {
          kaynak: "iskur",
          kaynakId: s.kimlik,
          baslik: s.baslik,
          sehir: s.sehir,
          url: `${DETAY_SAYFASI}?uiID=${s.kimlik}`,
          sonBasvuru: tarihCevir(s.sonBasvuru),
          // ekSurumu 4 = collected with no content cut (worker/yenidenoku.ts eskiKuralliMi)
          ham: { ...s, ekSurumu: 4 },
        };
        // The radio we searched with is authoritative; the row text is only a
        // fallback for the Özel searches.
        const kamuIlani = kamu || s.tur.startsWith("Kamu");
        // Over the per-run detail limit the ad is left out, not stored as a bare title:
        // once stored its id is known and the detail would never be opened (before
        // 12.12.2026 such ads kept only the Kamu marker for good). Unknown, it is read
        // on the next run, like the other sources do.
        if (detayAcilan >= detaySiniri) {
          ertelenen.add(s.kimlik);
          continue;
        }
        const aciklama = await detayOku(sayfa, s.kimlik, kamuIlani ? "Kamu" : "Özel", log).catch((e) => {
          log(`İŞKUR: ${s.kimlik} detayı okunamadı: ${(e as Error).message}`);
          return null;
        });
        detayAcilan++;
        // A failed read (timeout, empty page) is stored with a visible note; the daily
        // re-read (worker/yenidenoku.ts, "iskur" is in its sources) opens the detail again
        ilan.aciklama = aciklama || DETAY_OKUNAMADI_NOTU;
        // Marker goes first so it survives any downstream truncation, and is
        // set even without a detail text so the scorer always sees it.
        if (kamuIlani) ilan.aciklama = `${KAMU_ISARETI}\n${ilan.aciklama}`;
        toplanan.set(s.kimlik, ilan);
      }

      // Every listed ad read: the last page's "Sonraki" would not change the page
      if (toplam !== null && okunan >= toplam) break;
      const sonraki = await sonrakiSayfayaGec(sayfa, satirlar[0].kimlik);
      if (sonraki === "yok") {
        if (toplam !== null) throw new Error(`"Sonraki Sayfa" düğmesi yok ama ${toplam} ilanın ${okunan} tanesi okundu`);
        break;
      }
      if (sonraki === "degismedi") {
        // With the total known we only click on when rows are missing, so a page that
        // did not change is a failed load. Without it this is the old last-page signal.
        if (toplam !== null) throw new Error(`sonuç sayfası ${sayfaNo + 1} yüklenmedi (${okunan}/${toplam} ilan okundu)`);
        break;
      }
    }
    if (toplam !== null && okunan < toplam) {
      log(`İŞKUR: sayfa sınırı (${sayfaSiniri}) doldu, ${toplam} ilanın ${okunan} tanesi okundu`);
    }
  }

  try {
    // İŞKUR arama formu tek il alıyor; birden fazla şehir = il başına bir arama.
    // Only the Kamu workplace filter, with an empty term (see the note at the top).
    const ilListesi = iller.length ? iller : [null];
    const aramalar: { terim: string; il: string | null; isyeriTuru: IsyeriTuru }[] = ilListesi.map((il) => ({
      terim: "",
      il,
      isyeriTuru: "Kamu" as const,
    }));
    const basarisiz: string[] = [];
    for (const { terim, il, isyeriTuru } of aramalar) {
      const ad = isyeriTuru === "Kamu" ? "Kamu ilanları" : terim;
      try {
        await terimTara(terim, il, isyeriTuru);
      } catch (e) {
        // Bir aramanın hatası diğerlerini götürmesin: ilk koşuda "memur"un
        // sonuçları toplanmışken sonraki terimin goto'su düşünce hepsi gitmişti.
        const neden = (e as Error).message.split("\n")[0];
        basarisiz.push(`${il ?? ad} (${neden.slice(0, 120)})`);
        log(`İŞKUR: "${ad}" taraması düştü${il ? ` (${il})` : ""}: ${neden}`);
      }
    }
    // Hepsi düştüyse ve hiç satır okunmadıysa bu gerçek bir kırılmadır; dışarıya hata
    // olarak çık ki kariyer_taramalar'a yazılsın ve uyarı gitsin. A search that failed on
    // a later results page keeps the ads already read (their details are opened).
    if (aramalar.length && basarisiz.length === aramalar.length && !gorulen) {
      throw new Error(`bütün aramalar düştü (${basarisiz.join(", ")})`);
    }
    // A partial failure goes on the scan record as a warning; such a scan is tried again
    // within 2 hours, not 6 (worker/ana.ts yakinZamandaTarandiMi)
    if (basarisiz.length) {
      uyari = `${basarisiz.length}/${aramalar.length} ${iller.length ? "il" : "arama"} düştü: ${basarisiz.join(", ")}`;
    }
  } finally {
    await tarayici.close();
  }

  if (ertelenen.size) log(`İŞKUR: detay sınırı (${detaySiniri}) doldu, ${ertelenen.size} ilan sonraki taramaya bırakıldı`);
  return { ilanlar: [...toplanan.values()], gorulen, ...(uyari ? { uyari } : {}) };
}

interface ListeSatiri {
  kimlik: string;
  baslik: string;
  sehir: string;
  sonBasvuru: string;
  tur: string;
}

/**
 * Sonuç tablosunu okur. Kimlik, başlık bağlantısının postback hedefinden
 * çıkıyor: ctl04$ctlGridAcikIslerListeDetail$ctl02$flag_00009814453 -> 00009814453
 */
async function listeyiOku(sayfa: Page): Promise<ListeSatiri[]> {
  return sayfa.evaluate(() => {
    const sonuc: ListeSatiri[] = [];
    const baglantilar = document.querySelectorAll<HTMLAnchorElement>('a[href*="flag_"]');
    for (const a of baglantilar) {
      const eslesme = a.getAttribute("href")?.match(/flag_(\d+)/);
      if (!eslesme) continue;
      const satir = a.closest("tr");
      if (!satir) continue;
      const metin = satir.innerText.replace(/\s+/g, " ").trim();
      const sehir = metin.match(/Çalışma Yeri:\s*([^)]+)\)/)?.[1]?.trim() ?? "";
      const tarih = metin.match(/(\d{2}\.\d{2}\.\d{4})/)?.[1] ?? "";
      const tur = metin.match(/(Özel|Kamu)\s*\/\s*[^\d]+?(?=\s+\d|$)/)?.[0]?.trim() ?? "";
      sonuc.push({ kimlik: eslesme[1], baslik: a.textContent?.trim() ?? "", sehir, sonBasvuru: tarih, tur });
    }
    return sonuc;
  });
}

/**
 * İlan detayını okur. Bağlantı yeni pencere açıyor ama hedefi sabit bir
 * URL (AcikIsIlanDetay.aspx?uiID=...); pencere yakalamak yerine doğrudan
 * gidiyoruz — daha az kırılgan, daha hızlı.
 *
 * Sayfada giriş yapmadan da "İş Tanımı" ve "Nitelik ve Beceriler" görünüyor
 * (doğrulandı); yalnızca işyeri adı gizli. Giriş formu ve altbilgi metinden
 * atılıyor, gerisi olduğu gibi modele gidiyor.
 */
async function detayOku(sayfa: Page, kimlik: string, isyeriTuru: string, log: (mesaj: string) => void): Promise<string | null> {
  const detay = await sayfa.context().newPage();
  try {
    await detay.goto(
      `${DETAY_SAYFASI}?uiID=${encodeURIComponent(kimlik)}&isyeriTuru=${encodeURIComponent(isyeriTuru)}`,
      { waitUntil: "domcontentloaded", timeout: 30_000 }
    );
    await detay.waitForTimeout(600);
    const metin = temizle(await detay.evaluate(() => document.body.innerText));
    // An error, maintenance or empty page has none of the ad's headings. Taken as a failed
    // read (the caller stores the "okunamadı" note), so the daily re-read opens it again
    // instead of the page's menu passing for the ad text.
    if (!DETAY_BASLIKLARI.test(metin)) throw new Error(`ilan başlıkları yok (${metin.length} karakter), detay sayfası ilan değil`);
    return guvenlikTavani(metin, kimlik, log);
  } finally {
    await detay.close().catch(() => {});
  }
}

/**
 * ERR_ABORTED: bir önceki postback hâlâ uçuştayken yeni navigasyon başlayınca
 * tarayıcı ilkini kesiyor ve hata fırlatıyor. Kısa bekleyip bir kez daha denemek
 * yetiyor; ikinci de düşerse gerçek bir sorundur, yukarı fırlatılır.
 */
async function gotoDayanikli(sayfa: Page, url: string) {
  try {
    await sayfa.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  } catch (e) {
    if (!/ERR_ABORTED|net::/.test((e as Error).message)) throw e;
    await sayfa.waitForTimeout(1500);
    await sayfa.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
}

/**
 * Section headings of a real detail page (checked 13.12.2026: a Kamu ad has "Nitelik ve
 * Beceriler", "Meslek Bilgileri" and "Öğrenim ve Kişisel Bilgiler"; an Özel ad "İş Tanımı"
 * too). An unknown id gives an empty page.
 */
const DETAY_BASLIKLARI = /^(?:İş Tanımı|Nitelik ve Beceriler|Meslek Bilgileri)$/m;

/** Text the results grid shows for an empty search (seen 13.12.2026, Kamu + BAYBURT) */
const SONUC_YOK = /kayıt bulunamadı/i;

/**
 * Waits for the search's outcome: result rows, or the grid's empty-result text. Neither
 * within the time limit means the results page did not load; that is thrown, so the
 * search counts as failed instead of as an empty one.
 */
async function sonucuBekle(sayfa: Page): Promise<"liste" | "bos"> {
  try {
    const durum = await sayfa.waitForFunction(
      (yok) => {
        if (document.querySelector('a[href*="flag_"]')) return "liste";
        return new RegExp(yok, "i").test(document.body?.innerText ?? "") ? "bos" : false;
      },
      SONUC_YOK.source,
      { timeout: 60_000 }
    );
    return (await durum.jsonValue()) as "liste" | "bos";
  } catch (e) {
    throw new Error(`sonuç sayfası yüklenmedi (ne ilan satırı ne "kayıt bulunamadı" geldi): ${(e as Error).message.split("\n")[0]}`);
  }
}

/** "Toplam Kayıt: 46" under the grid; null when the pager text is not found */
async function toplamKayit(sayfa: Page): Promise<number | null> {
  const metin = await sayfa.evaluate(() => document.body?.innerText ?? "");
  const m = metin.match(/Toplam Kayıt:\s*([\d.]+)/i);
  return m ? Number(m[1].replace(/\./g, "")) : null;
}

/**
 * Clicks "Sonraki Sayfa" and waits until the grid's first row is another ad. "degismedi"
 * when it did not change in time: the last page (whose button stays) or a failed load.
 */
async function sonrakiSayfayaGec(sayfa: Page, ilkKimlik: string): Promise<"gecti" | "yok" | "degismedi"> {
  // Gerçek hedef: ctl04$ctlDataPagerDetay$btnNext ("Sonraki Sayfa >")
  const sonraki = sayfa.locator('a[href*="ctlDataPagerDetay$btnNext"]').first();
  if (!(await sonraki.count())) return "yok";
  await Promise.all([
    sayfa.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => {}),
    sonraki.click(),
  ]);
  const degisti = await sayfa
    .waitForFunction(
      (onceki) => {
        const ilk = document.querySelector('a[href*="flag_"]')?.getAttribute("href")?.match(/flag_(\d+)/)?.[1];
        return Boolean(ilk) && ilk !== onceki;
      },
      ilkKimlik,
      { timeout: 60_000 }
    )
    .then(() => true)
    .catch(() => false);
  return degisti ? "gecti" : "degismedi";
}

/**
 * Detay metninden gürültüyü atar: giriş formu satırları ve altbilgi.
 * Kırpma DAR tutuluyor — bir önceki sürüm "Meslek Bilgileri"nden başlatıp
 * üstündeki iş tanımını yiyordu. Bilinmeyen satır atılmaz, modele gider.
 */
const GURULTU = [
  /^İşgücü İstemi$/,
  /sisteme giriş yapınız/i,
  /^T\.C\. Kimlik No$/,
  /^Şifre$/,
  /^Yeni Üye/,
  /^Türkiye İş Kurumu ©/,
];

function temizle(metin: string): string {
  const satirlar = metin
    .split("\n")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s && !GURULTU.some((g) => g.test(s)));
  // "İş Tanımı" ile "Nitelik ve Beceriler" çoğu ilanda birebir aynı metin;
  // ikisini de göndermek token israfı. Aynıysa ikincisini atıyoruz.
  const tanim = satirlar.indexOf("İş Tanımı");
  const nitelik = satirlar.indexOf("Nitelik ve Beceriler");
  if (tanim !== -1 && nitelik > tanim + 1 && satirlar[tanim + 1] === satirlar[nitelik + 1]) {
    satirlar.splice(nitelik, 2);
  }
  return satirlar.join("\n");
}

// The whole detail text is kept (12.12.2026: no content cut). Kamu detail pages
// open with 4,000-12,000 characters of "Genel Hususlar" boilerplate and carry
// the ad-specific part (ÖZEL ŞARTLAR, Meslek Bilgileri, Öğrenim ve Kişisel
// Bilgiler) at the very END; a former 8k head cut lost exactly that, and a
// later 59.8k middle cut lost the exam procedure and document lists.
// The only limit left is the technical safety ceiling near the model's
// capacity (ILAN_MODEL_SINIRI), which no real İŞKUR page comes near. Should a
// page ever pass it, the MIDDLE goes, never the tail, with a visible
// "kısaltıldı" marker and a GUVENLIK_TAVANI log line; room is left for the Kamu
// marker line.
const ACIKLAMA_SINIRI = ILAN_MODEL_SINIRI - 200;
const kesintiIsareti = (n: number) => `\n[… ${n} karakter kısaltıldı]\n`;

function guvenlikTavani(metin: string, kimlik: string, log: (mesaj: string) => void): string {
  if (metin.length <= ACIKLAMA_SINIRI) return metin;
  // Start the tail on a line boundary so a table row is not split in half.
  const kuyruk = metin.slice(-Math.floor(ACIKLAMA_SINIRI / 3)).replace(/^[^\n]*\n/, "");
  // The marker's length depends on the count; 40 characters cover it
  const bas = metin.slice(0, ACIKLAMA_SINIRI - 40 - kuyruk.length);
  const atilan = metin.length - bas.length - kuyruk.length;
  log(`GUVENLIK_TAVANI İŞKUR ${kimlik}: detay metni ${metin.length} karakter, ${ACIKLAMA_SINIRI} tavanını aştı; ortadan ${atilan} karakter kısaltıldı`);
  return bas + kesintiIsareti(atilan) + kuyruk;
}

/** "16.10.2026" -> "2026-10-16" */
function tarihCevir(tr: string): string | undefined {
  const m = tr.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : undefined;
}

// Copies of announcement PDFs whose source has no lasting per-ad link (Kamu İlan).
//
// kamuilan.sbb.gov.tr issues a new `kod` link on every page load and answers it with the PDF
// only when the request comes from its own page (re-measured 14.12.2026: 1.2 kB error page
// otherwise), so "İlanı aç" could only open the home page. The collector already downloads
// the PDF to read it; the bytes are copied to the public Storage bucket "kariyer-belgeler"
// (db/kariyer-belgeler.sql) and the copy's address becomes the ad's url, which the site
// and the e-mails use as they are. Best effort: when the bucket is missing or an upload
// fails, the ad keeps the home page as before.

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "../../lib/supabase-server";

export const BELGE_KOVASI = "kariyer-belgeler";
/** Path prefix per source; the bucket's write policy accepts only these */
const ON_EK = "kamuilan/";
/**
 * After this many days past an ad's deadline its copy is deleted; the list hides it long
 * before. Not when she applied: Başvurularım and the follow-up e-mails keep linking it.
 */
const SAKLAMA_GUN = 60;
/** An ad without a deadline: its copy is deleted this many days after it was first seen */
const TARIHSIZ_SAKLAMA_GUN = 120;
/** Upload failures for a missing bucket: not tried again for this long */
const BEKLEME_MS = 55 * 60_000;

let kapaliZaman = 0;

/** Whether uploads are worth trying now (the bucket was not found within the last hour) */
export const depoAcikMi = () => Date.now() - kapaliZaman > BEKLEME_MS;

const pdfMi = (b: Uint8Array) => b.length > 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46; // "%PDF"

/**
 * "kamuilan/<id>-<content hash>.pdf". The name follows the bytes, so an upload never
 * replaces a file (the bucket allows no update): the same file is the same name, a changed
 * file a new one. Ids are hashes of the list row, so safe as file names.
 */
export const belgeYolu = (kaynakId: string, bayt: Uint8Array) =>
  `${ON_EK}${kaynakId.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha1").update(bayt).digest("hex").slice(0, 12)}.pdf`;

/** The object path of one of our copies' public address, or null */
export function adrestenYol(url: string | null | undefined): string | null {
  const isaret = `/storage/v1/object/public/${BELGE_KOVASI}/`;
  const i = url?.indexOf(isaret) ?? -1;
  return url && i >= 0 ? decodeURIComponent(url.slice(i + isaret.length).split("?")[0]) : null;
}

/** The public address of a stored copy */
export function belgeAdresi(yol: string, db: SupabaseClient = createServerSupabaseClient()): string {
  return db.storage.from(BELGE_KOVASI).getPublicUrl(yol).data.publicUrl;
}

/** Whether a stored url is one of our copies */
export const belgeAdresiMi = (url: string | null | undefined) => Boolean(url && url.includes(`/storage/v1/object/public/${BELGE_KOVASI}/`));

/**
 * Stores the bytes of an ad's PDF and returns the copy's public address, or null (not a PDF,
 * bucket missing, upload failed). Takes a copy of the bytes: the PDF reader may detach the
 * buffer it is given.
 */
export async function belgeSakla(kaynakId: string, veri: ArrayBuffer, log: (m: string) => void): Promise<string | null> {
  if (!depoAcikMi()) return null;
  const bayt = new Uint8Array(veri.slice(0));
  if (!pdfMi(bayt)) return null;
  const db = createServerSupabaseClient();
  const yol = belgeYolu(kaynakId, bayt);
  try {
    const { error } = await db.storage.from(BELGE_KOVASI).upload(yol, bayt, { contentType: "application/pdf", upsert: false, cacheControl: "86400" });
    // The same bytes were stored before (a re-read, or a second run): that copy serves
    if (error && /already exists|duplicate/i.test(error.message)) return belgeAdresi(yol, db);
    if (error) {
      if (/bucket not found/i.test(error.message)) {
        kapaliZaman = Date.now();
        log(`Belge deposu yok ("${BELGE_KOVASI}"; db/kariyer-belgeler.sql çalıştırılmalı), ilan bağlantısı ana sayfa kaldı`);
      } else {
        log(`İlan PDF'i depoya yüklenemedi (${yol}): ${error.message}`);
      }
      return null;
    }
  } catch (e) {
    log(`İlan PDF'i depoya yüklenemedi (${yol}): ${(e as Error).message}`);
    return null;
  }
  return belgeAdresi(yol, db);
}

/** A stored ad whose url should now point at its copy */
export interface BelgeAdresi {
  kaynakId: string;
  url: string;
}

/**
 * Writes the copies' addresses into stored ads (single-row updates); returns how many rows
 * changed. An ad that is new this run is not stored yet and carries the address itself.
 */
export async function belgeAdresleriniYaz(db: SupabaseClient, kaynak: string, adresler: BelgeAdresi[], log: (m: string) => void): Promise<number> {
  let yazilan = 0;
  for (const a of adresler) {
    const { data, error } = await db.from("kariyer_ilanlar").update({ url: a.url }).eq("kaynak", kaynak).eq("kaynak_id", a.kaynakId).select("id");
    if (error) log(`  ilan bağlantısı yazılamadı (${a.kaynakId}): ${error.message}`);
    else yazilan += data?.length ?? 0;
  }
  if (yazilan) log(`${kaynak}: ${yazilan} ilanın bağlantısı depodaki PDF kopyasına çevrildi`);
  return yazilan;
}

/**
 * Deletes the copies of ads whose deadline passed more than SAKLAMA_GUN days ago (or, with no
 * deadline, first seen TARIHSIZ_SAKLAMA_GUN days ago), except ads she applied to, and points
 * those ads back at the source's home page, so the bucket does not grow without bound. Only
 * the files the storage confirms deleted are reverted. At most 100 per run; best effort.
 */
export async function eskiBelgeleriSil(db: SupabaseClient, kaynak: string, anaSayfa: string, log: (m: string) => void): Promise<number> {
  if (!depoAcikMi()) return 0;
  const gunOnce = (gun: number) => new Date(Date.now() - gun * 86_400_000).toISOString();
  const sinir = gunOnce(SAKLAMA_GUN).slice(0, 10);
  const { data, error } = await db
    .from("kariyer_ilanlar")
    .select("id, url, kariyer_eslesmeler(basvuru_durumu)")
    .eq("kaynak", kaynak)
    .like("url", `%/storage/v1/object/public/${BELGE_KOVASI}/%`)
    .or(`son_basvuru.lt.${sinir},and(son_basvuru.is.null,gorulme.lt.${gunOnce(TARIHSIZ_SAKLAMA_GUN)})`)
    .limit(100);
  if (error) throw new Error(error.message);
  type Satir = { id: string; url: string | null; kariyer_eslesmeler: { basvuru_durumu: string | null } | { basvuru_durumu: string | null }[] | null };
  const basvurdu = (r: Satir) => [r.kariyer_eslesmeler ?? []].flat().some((e) => e?.basvuru_durumu);
  const satirlar = ((data ?? []) as Satir[])
    .filter((r) => !basvurdu(r))
    .map((r) => ({ id: r.id, yol: adrestenYol(r.url) }))
    .filter((r): r is { id: string; yol: string } => r.yol !== null);
  if (!satirlar.length) return 0;
  const { data: silinen, error: h } = await db.storage.from(BELGE_KOVASI).remove(satirlar.map((r) => r.yol));
  if (h) throw new Error(h.message);
  // A refused delete comes back without an error and with an empty list: nothing is reverted
  const silinenYollar = new Set((silinen ?? []).map((o) => o.name));
  const geriAlinacak = satirlar.filter((r) => silinenYollar.has(r.yol));
  if (geriAlinacak.length < satirlar.length) {
    log(`${kaynak}: ${satirlar.length - geriAlinacak.length} eski PDF kopyası silinemedi (depo izni?)`);
  }
  for (const r of geriAlinacak) {
    const { error: h2 } = await db.from("kariyer_ilanlar").update({ url: anaSayfa }).eq("id", r.id);
    if (h2) log(`  eski PDF kopyasının bağlantısı geri alınamadı (${r.id}): ${h2.message}`);
  }
  if (geriAlinacak.length) log(`${kaynak}: süresi geçeli ${SAKLAMA_GUN} günü aşan ${geriAlinacak.length} ilanın PDF kopyası silindi`);
  return geriAlinacak.length;
}

import { NextResponse } from "next/server";
import { kapiKontrol } from "@/lib/ders-server";

export const runtime = "nodejs";

/**
 * Formerly deleted every stored ad (the "Tüm ilanları temizle" button on the
 * profile tab). Closed on 09.12.2026: the button sat on the user's own screen,
 * and mass deletes are done only through SQL the developer runs. Kept as a 410
 * so an old open tab gets a clear answer instead of a 404.
 */
export async function DELETE() {
  const engel = await kapiKontrol();
  if (engel) return engel;
  return NextResponse.json({ hata: "Bu işlem kapatıldı." }, { status: 410 });
}

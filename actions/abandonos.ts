"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { assertPermissao } from "@/lib/permissoes-server";

/**
 * Tira um checkout abandonado da lista (já falei com a pessoa, ou não vale
 * insistir). Não apaga nada: se ela voltar ao checkout, o abandono reaparece.
 */
export async function dispensarAbandono(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  await assertPermissao("pedidos.status");
  const r = await prisma.leadCheckout.updateMany({
    where: { id, dispensadoEm: null },
    data: { dispensadoEm: new Date() },
  });
  if (r.count === 0) return { ok: false, error: "Esse abandono já saiu da lista." };
  revalidatePath("/admin/pedidos");
  return { ok: true };
}

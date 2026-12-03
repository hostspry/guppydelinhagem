import "server-only";
import { prisma } from "@/lib/prisma";
import { notificarLeadsAbandonados } from "@/lib/notificacoes";

// Avisa no Telegram os leads do checkout que preencheram contato mas não viraram
// pedido dentro da janela (abandono real). Marca notificadoEm ANTES de enviar
// (não repete). Só leads dos últimos 2 dias (não ressuscita antigos se o cron
// ficou fora do ar). Nunca lança — é chamado pelo cron.
// A lista completa, com o carrinho, fica em /admin/pedidos?aba=abandonos.

const JANELA_MIN_MS = 15 * 60 * 1000; // espera ~15 min antes de considerar abandono
const JANELA_MAX_MS = 48 * 60 * 60 * 1000;

function itensDoLead(json: unknown): { nome: string; quantidade: number }[] | null {
  if (!Array.isArray(json)) return null;
  const itens = json.flatMap((x) =>
    x && typeof x === "object" && typeof (x as { nome?: unknown }).nome === "string"
      ? [
          {
            nome: (x as { nome: string }).nome,
            quantidade: Number((x as { quantidade?: unknown }).quantidade) || 1,
          },
        ]
      : [],
  );
  return itens.length ? itens : null;
}

export async function processarLeadsAbandonados(): Promise<{ notificados: number }> {
  const agora = Date.now();
  const leads = await prisma.leadCheckout.findMany({
    where: {
      convertido: false,
      notificadoEm: null,
      capturadoEm: {
        lte: new Date(agora - JANELA_MIN_MS),
        gte: new Date(agora - JANELA_MAX_MS),
      },
    },
    orderBy: { capturadoEm: "asc" },
    take: 50,
    select: { id: true, nome: true, telefone: true, email: true, itens: true, valor: true },
  });
  if (leads.length === 0) return { notificados: 0 };

  // Marca antes de avisar (idempotência contra execução concorrente do cron).
  await prisma.leadCheckout.updateMany({
    where: { id: { in: leads.map((l) => l.id) } },
    data: { notificadoEm: new Date() },
  });
  await notificarLeadsAbandonados(
    leads.map((l) => ({
      nome: l.nome,
      telefone: l.telefone,
      email: l.email,
      itens: itensDoLead(l.itens),
      valor: l.valor == null ? null : Number(l.valor),
    })),
  );
  return { notificados: leads.length };
}

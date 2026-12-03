import { prisma } from "../prisma";
import type { Prisma } from "../generated/prisma/client";

/**
 * Checkouts abandonados: a pessoa deu o contato no checkout e não fechou o
 * pedido. Aparecem em /admin/pedidos?aba=abandonados.
 *
 * A janela de 15 min é a mesma do aviso no Telegram (lib/leads-abandono): antes
 * disso a pessoa ainda pode estar digitando o endereço ou pagando o Pix.
 */
const ESPERA_MS = 15 * 60 * 1000;
// Depois de um mês a pessoa já comprou em outro lugar ou esqueceu: não vale o contato.
const VALIDADE_MS = 30 * 24 * 60 * 60 * 1000;

export type ItemAbandono = {
  produtoId: string;
  nome: string;
  quantidade: number;
  precoPix: number;
};

export type AbandonoListItem = {
  id: string;
  nome: string | null;
  telefone: string | null;
  email: string | null;
  capturadoEm: Date;
  atualizadoEm: Date;
  itens: ItemAbandono[] | null;
  valor: number | null;
  visitanteId: string | null;
};

function filtroAbertos(): Prisma.LeadCheckoutWhereInput {
  return {
    convertido: false,
    dispensadoEm: null,
    atualizadoEm: {
      lte: new Date(Date.now() - ESPERA_MS),
      gte: new Date(Date.now() - VALIDADE_MS),
    },
  };
}

function lerItens(json: Prisma.JsonValue | null): ItemAbandono[] | null {
  if (!Array.isArray(json)) return null;
  const itens = json.flatMap((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return [];
    const o = x as Record<string, unknown>;
    if (typeof o.nome !== "string") return [];
    return [
      {
        produtoId: typeof o.produtoId === "string" ? o.produtoId : "",
        nome: o.nome,
        quantidade: typeof o.quantidade === "number" ? o.quantidade : 1,
        precoPix: typeof o.precoPix === "number" ? o.precoPix : 0,
      },
    ];
  });
  return itens.length ? itens : null;
}

export async function listAbandonos(): Promise<AbandonoListItem[]> {
  const linhas = await prisma.leadCheckout.findMany({
    where: filtroAbertos(),
    orderBy: { atualizadoEm: "desc" },
    take: 200,
    select: {
      id: true,
      nome: true,
      telefone: true,
      email: true,
      capturadoEm: true,
      atualizadoEm: true,
      itens: true,
      valor: true,
      visitanteId: true,
    },
  });
  return linhas.map((l) => ({
    ...l,
    itens: lerItens(l.itens),
    valor: l.valor == null ? null : Number(l.valor),
  }));
}

/** Para o selo da aba: quantos abandonos ainda esperam um contato. */
export async function contarAbandonos(): Promise<number> {
  return prisma.leadCheckout.count({ where: filtroAbertos() });
}

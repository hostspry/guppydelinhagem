"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  checkoutSchema,
  checkoutBaseSchema,
  type CheckoutInput,
  type CheckoutFormInput,
} from "@/lib/validations/checkout";
import type { ProductType } from "@/lib/generated/prisma/enums";
import {
  calcularPesoECaixa,
  carrinhoTemCargaViva,
  cotarFrete,
  cotarFreteSeco,
  volumesDoCarrinhoSeco,
} from "@/lib/shipping";
import { getPaymentProvider } from "@/lib/payments/registry";
import { mensagemRecusa } from "@/lib/payments/mercadopago";
import { transicionarParaPago } from "@/lib/pedido-baixa";
import {
  notificarTentativaCompra,
  notificarPedidoPago,
} from "@/lib/notificacoes";
import { registrarFalhaCartao } from "@/lib/pagamento-tentativas";
import { gravarPagamentoCartao } from "@/lib/pagamento-cartao";
import { acharClienteExistente } from "@/lib/cliente-existente";
import { calcularPrecos } from "@/lib/precos";
import {
  normalizarCodigo,
  cupomVigente,
  calcularDescontoCupom,
  itemElegivel,
  type CupomCalculo,
  type ItemPrecificadoCupom,
} from "@/lib/cupom";
import { resolverCampanhaInfo } from "@/lib/campanha";
import {
  freteGratisDaCampanha,
  precoComCampanha,
  type CampanhaInfo,
  type FreteGratisCampanha,
} from "@/lib/campanha-core";
import { getCupomByCodigo } from "@/lib/queries/cupons";
import {
  getConfigPreco,
  getFreteGratisConfig,
  getConfiguracaoLoja,
  getMaxPeixesFreteAuto,
  getTaxaEmbalagemSeco,
} from "@/lib/queries/config";
import { COMPOSICAO_LABEL } from "@/lib/composicoes";
import { freteGollog, LOJA_ENDERECO } from "@/lib/constants";
import type { EnderecoEntrega } from "@/lib/validations/pedido";
import {
  ProviderPagamento,
  MetodoPagamento,
  StatusPagamento,
  FormaPagamento,
  Transportadora,
} from "@/lib/generated/prisma/enums";
import type { Prisma, OrderStatus } from "@/lib/generated/prisma/client";
import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { semanaDaChave, semanasDisponiveis } from "@/lib/semana-envio";
import { identificarVisitante } from "@/lib/rastreio/identificar";
import { COOKIE_VISITANTE } from "@/lib/rastreio/servidor";

/**
 * Freio das ações públicas do checkout.
 *
 * Elas rodam sem login (o checkout é guest), então sem trava viram ferramenta:
 * cartão para testar número roubado em lote, cupom para descobrir código secreto
 * por tentativa, pedido/Pix para encher o banco e gastar chamada de gateway.
 *
 * Os limites são folgados para gente de verdade — quem compra não clica 20 vezes
 * em um minuto — e apertados para script.
 */
async function travaCheckout(
  acao: string,
  limite: number,
  janelaMs: number,
): Promise<{ ok: true } | { ok: false; erro: string }> {
  const ip = clientIp(await headers());
  const r = rateLimit(`checkout-${acao}:${ip}`, limite, janelaMs);
  if (r.ok) return { ok: true };
  return {
    ok: false,
    erro: `Muitas tentativas seguidas. Espere ${r.retryAfter}s e tente de novo.`,
  };
}

const TETO_PARCELAS = 12;

// Base do site p/ as back_urls do Checkout Pro (retorno do ambiente do MP).
const SITE_URL = "https://www.guppydelinhagem.com.br";

const round2 = (n: number) => Math.round(n * 100) / 100;

export type CheckoutPixData = {
  numero: string;
  /** Vai na URL de acompanhamento; sem ele a página mostra só o status. */
  token?: string;
  valor: number;
  qrCodeBase64: string | null; // MP: PNG embutido em base64
  qrPngUrl: string | null; // PagBank: link do PNG do QR (renderiza direto)
  copiaECola: string | null;
  ticketUrl: string | null;
  expiraEm: string | null; // ISO
};

export type CheckoutResult =
  | { ok: true; data: CheckoutPixData }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

/**
 * Emite a cobrança Pix no MP e grava a linha Pagamento + amarra o id no pedido.
 * Reusado por criarPedidoCheckout e gerarNovoPix. Lança se o MP falhar (o
 * chamador decide o que fazer com o pedido); falha ao gravar a linha Pagamento é
 * só logada (o Pix já existe no MP, não dá pra perder o QR pro cliente).
 */
async function emitirPix(args: {
  orderId: string;
  numero: string;
  valor: number;
  pagador: {
    nome?: string | null;
    sobrenome?: string | null;
    email: string;
    cpfCnpj?: string | null;
  };
  /** Segredo do link de acompanhamento (vai na URL de sucesso). */
  token?: string;
}): Promise<CheckoutPixData> {
  const provider = getPaymentProvider(ProviderPagamento.MERCADO_PAGO);
  const pix = await provider.criarPagamentoPix({
    orderId: args.orderId,
    valor: args.valor,
    descricao: `Pedido ${args.numero} — Guppy de Linhagem`,
    pagador: args.pagador,
  });

  try {
    await prisma.pagamento.create({
      data: {
        orderId: args.orderId,
        provider: ProviderPagamento.MERCADO_PAGO,
        metodo: MetodoPagamento.PIX,
        status:
          pix.status === StatusPagamento.PAGO
            ? StatusPagamento.PAGO
            : StatusPagamento.PENDENTE,
        valor: args.valor,
        externalId: pix.externalId,
        qrCode: pix.qrCode, // copia-e-cola (EMV)
        linkPagamento: pix.ticketUrl,
        payloadRaw: {
          qrCodeBase64: pix.qrCodeBase64,
          ticketUrl: pix.ticketUrl,
          expiraEm: pix.expiraEm ? pix.expiraEm.toISOString() : null,
        } as Prisma.InputJsonValue,
      },
    });
    await prisma.order.update({
      where: { id: args.orderId },
      data: { mpPaymentId: pix.externalId },
    });
  } catch (e) {
    console.error("[checkout] gravar Pagamento", e);
  }

  return {
    numero: args.numero,
    token: args.token,
    valor: args.valor,
    qrCodeBase64: pix.qrCodeBase64,
    qrPngUrl: null,
    copiaECola: pix.copiaECola ?? pix.qrCode,
    ticketUrl: pix.ticketUrl,
    expiraEm: pix.expiraEm ? pix.expiraEm.toISOString() : null,
  };
}

export type PagadorCheckout = {
  nome: string;
  sobrenome: string | null;
  email: string;
  cpfCnpj: string;
};

// Item já precificado p/ o additional_info.items do cartão (antifraude MP).
export type ItemCartaoMp = {
  id: string;
  title: string;
  categoryId: string;
  quantity: number;
  unitPrice: number; // preço efetivo no cartão (com campanha/cupom)
  pictureUrl: string | null; // foto do produto (o MP pede em produto físico)
};

export type OrderCriado = {
  orderId: string;
  numero: string;
  /** Segredo do link de acompanhamento — sem ele a página mostra só o status. */
  publicToken: string;
  clienteId: string; // p/ o histórico do pagador no antifraude do MP
  valorPix: number; // total a cobrar no Pix (com desconto) — recalculado no servidor
  valorCartao: number; // total a cobrar no cartão (cheio) — recalculado no servidor
  pagador: PagadorCheckout;
  reused: boolean; // true = reaproveitou um AGUARDANDO existente (não deletar em erro)
  tipoEntrega: "ENVIO" | "RETIRADA"; // RETIRADA → cartão usa endereço da loja no shipments
  // Dados (normalizados no servidor) p/ o additional_info do cartão — antifraude MP.
  telefone: string; // só dígitos
  endereco: {
    cep: string; // só dígitos
    uf: string;
    cidade: string;
    logradouro: string;
    numero: string;
  };
  itens: ItemCartaoMp[];
};

// Item precificado no servidor (fonte da verdade). precoCheio = cartão à vista;
// precoPix = com desconto efetivo. Reusado por criarOrderDoCheckout (cobrança) e
// precificarCheckout (exibição).
type ItemPrecificado = {
  productId: string;
  categoryId: string;
  nomeProduto: string;
  precoCheio: number;
  precoPix: number;
  descontoPixPercent: number;
  quantidade: number;
  imagemSnapshot: string | null;
  composicao: CheckoutInput["itens"][number]["composicao"];
  qtdMachos: number | null;
  qtdFemeas: number | null;
  qtdPeixes: number;
  // Insumos de frete: decidem carga viva x seco e montam o volume do ME.
  tipo: ProductType;
  pesoGramas: number | null;
  comprimento: number | null;
  largura: number | null;
  altura: number | null;
};

type PrecificacaoResult =
  | {
      ok: true;
      itens: ItemPrecificado[];
      totalPeixes: number;
      subtotalCheio: number;
      subtotalPix: number;
    }
  | { ok: false; error: string };

/**
 * Empresa do Melhor Envio → enum Transportadora. O enum tem 3 valores e o
 * catálogo do ME muda sozinho, então só Jadlog tem correspondência direta; o
 * resto vira OUTRO e o nome real fica em Order.servicoEnvioNome.
 */
function transportadoraDoServico(empresa: string): Transportadora {
  return /jadlog/i.test(empresa) ? Transportadora.JADLOG : Transportadora.OUTRO;
}

/**
 * Recalcula preço de cada item DO BANCO (cheio + Pix com desconto efetivo via
 * lib/precos + ConfiguracaoLoja). Fonte única da verdade — nunca confia no client.
 */
async function precificarItens(
  itens: CheckoutInput["itens"],
): Promise<PrecificacaoResult> {
  const produtoIds = [...new Set(itens.map((i) => i.produtoId))];
  const [produtos, config] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: produtoIds }, ativo: true },
      select: {
        id: true,
        categoryId: true,
        nome: true,
        preco: true,
        descontoPix: true,
        usarDescontoPixGlobal: true,
        tipo: true,
        peso: true,
        comprimento: true,
        largura: true,
        altura: true,
        videos: {
          where: { principal: true },
          take: 1,
          select: { thumbnailUrl: true },
        },
        // Produto sem vídeo (ração, criadeira) tem a foto como capa: sem isto o
        // item ficaria sem imagem no pedido, no painel e no e-mail do cliente.
        imagens: { orderBy: { ordem: "asc" }, take: 1, select: { url: true } },
        variantes: {
          where: { ativo: true },
          select: {
            composicao: true,
            preco: true,
            qtdMachos: true,
            qtdFemeas: true,
          },
        },
      },
    }),
    getConfigPreco(),
  ]);
  const pmap = new Map(produtos.map((p) => [p.id, p]));

  const out: ItemPrecificado[] = [];
  let totalPeixes = 0;
  let subtotalCheio = 0;
  let subtotalPix = 0;

  for (const item of itens) {
    const prod = pmap.get(item.produtoId);
    if (!prod) {
      return { ok: false, error: "Um dos produtos não está mais disponível." };
    }
    const descontoProprio =
      prod.descontoPix == null ? null : Number(prod.descontoPix);

    if (item.composicao) {
      const variante = prod.variantes.find(
        (v) => v.composicao === item.composicao,
      );
      if (!variante) {
        return {
          ok: false,
          error: `A composição escolhida de "${prod.nome}" não está mais disponível.`,
        };
      }
      const calc = calcularPrecos(
        {
          precoBase: Number(variante.preco),
          descontoPixProprio: descontoProprio,
          usarDescontoPixGlobal: prod.usarDescontoPixGlobal,
        },
        config,
      );
      const qtdPeixes = variante.qtdMachos + variante.qtdFemeas;
      totalPeixes += qtdPeixes * item.quantidade;
      subtotalCheio += calc.precoCartao * item.quantidade;
      subtotalPix += calc.precoPix * item.quantidade;
      out.push({
        productId: prod.id,
        categoryId: prod.categoryId,
        nomeProduto: `${prod.nome} — ${COMPOSICAO_LABEL[item.composicao]}`,
        precoCheio: calc.precoCartao,
        precoPix: calc.precoPix,
        descontoPixPercent: calc.descontoPixPercent,
        quantidade: item.quantidade,
        imagemSnapshot: prod.videos[0]?.thumbnailUrl ?? prod.imagens[0]?.url ?? null,
        composicao: item.composicao,
        qtdMachos: variante.qtdMachos,
        qtdFemeas: variante.qtdFemeas,
        qtdPeixes,
        tipo: prod.tipo,
        pesoGramas: prod.peso == null ? null : Math.round(Number(prod.peso) * 1000),
        comprimento: prod.comprimento == null ? null : Number(prod.comprimento),
        largura: prod.largura == null ? null : Number(prod.largura),
        altura: prod.altura == null ? null : Number(prod.altura),
      });
    } else {
      const calc = calcularPrecos(
        {
          precoBase: Number(prod.preco),
          descontoPixProprio: descontoProprio,
          usarDescontoPixGlobal: prod.usarDescontoPixGlobal,
        },
        config,
      );
      subtotalCheio += calc.precoCartao * item.quantidade;
      subtotalPix += calc.precoPix * item.quantidade;
      out.push({
        productId: prod.id,
        categoryId: prod.categoryId,
        nomeProduto: prod.nome,
        precoCheio: calc.precoCartao,
        precoPix: calc.precoPix,
        descontoPixPercent: calc.descontoPixPercent,
        quantidade: item.quantidade,
        imagemSnapshot: prod.videos[0]?.thumbnailUrl ?? prod.imagens[0]?.url ?? null,
        composicao: null,
        qtdMachos: null,
        qtdFemeas: null,
        qtdPeixes: 0,
        tipo: prod.tipo,
        pesoGramas: prod.peso == null ? null : Math.round(Number(prod.peso) * 1000),
        comprimento: prod.comprimento == null ? null : Number(prod.comprimento),
        largura: prod.largura == null ? null : Number(prod.largura),
        altura: prod.altura == null ? null : Number(prod.altura),
      });
    }
  }

  return {
    ok: true,
    itens: out,
    totalPeixes,
    subtotalCheio: round2(subtotalCheio),
    subtotalPix: round2(subtotalPix),
  };
}

// ── Cupom de desconto (revalidado e recalculado SEMPRE no servidor) ───────────

type CupomResolvido = {
  cupomId: string;
  codigo: string;
  modoAplicacao: CupomCalculo["modoAplicacao"];
  descontoPix: number;
  descontoCartao: number;
};

type ResolverCupomResult =
  | { status: "nenhum" } // sem código informado
  | { status: "invalido"; motivo: string }
  | { status: "ok"; data: CupomResolvido };

/**
 * Resolve um código de cupom contra os itens JÁ precificados pelo servidor: busca,
 * checa vigência (datas/limite/estoque do escopo) e calcula o desconto nos dois
 * métodos (Pix e cartão). Fonte única usada pela validação no carrinho e pelo
 * recálculo antifraude no checkout.
 */
async function resolverCupom(
  codigo: string | null | undefined,
  itens: ItemPrecificadoCupom[],
): Promise<ResolverCupomResult> {
  if (!codigo || !codigo.trim()) return { status: "nenhum" };

  const cupom = await getCupomByCodigo(normalizarCodigo(codigo));
  if (!cupom) return { status: "invalido", motivo: "Cupom não encontrado." };
  // Cupom de CAMPANHA não é digitável — ele já se aplica sozinho na vitrine. Mas só
  // afirmar "já aplicado" se a campanha realmente cobre algum item do carrinho;
  // senão, não prometer um desconto que não está lá.
  if (cupom.tipoCupom !== "SECRETO") {
    const catIds = cupom.categorias.map((c) => c.id);
    const prodIds = cupom.produtos.map((p) => p.id);
    const cobre =
      cupom.escopo === "TODOS" ||
      itens.some((i) =>
        cupom.escopo === "CATEGORIAS"
          ? catIds.includes(i.categoryId)
          : prodIds.includes(i.productId),
      );
    return {
      status: "invalido",
      motivo: cobre
        ? "Este cupom já é aplicado automaticamente nos produtos."
        : "Este código é de uma promoção automática e não vale para os itens do seu carrinho.",
    };
  }

  const calc: CupomCalculo = {
    tipoValor: cupom.tipoValor,
    valor: Number(cupom.valor),
    escopo: cupom.escopo,
    modoAplicacao: cupom.modoAplicacao,
    pedidoMinimo: cupom.pedidoMinimo == null ? null : Number(cupom.pedidoMinimo),
    categoriaIds: cupom.categorias.map((c) => c.id),
    produtoIds: cupom.produtos.map((p) => p.id),
  };

  // Produtos do escopo (estoque) p/ a regra "encerra ao esgotar estoque".
  // `tipo` e `estoque` vão junto: sem eles, produto seco (pool 0/0) seria lido
  // como esgotado e o cupom nunca valeria.
  const produtosEscopo =
    cupom.escopo === "PRODUTOS"
      ? cupom.produtos.map((p) => ({
          tipo: p.tipo,
          estoque: p.estoque,
          estoqueMachos: p.estoqueMachos,
          estoqueFemeas: p.estoqueFemeas,
        }))
      : cupom.escopo === "CATEGORIAS"
        ? cupom.categorias.flatMap((c) => c.produtos)
        : [];

  const vig = cupomVigente(
    {
      ativo: cupom.ativo,
      validoDe: cupom.validoDe,
      validoAte: cupom.validoAte,
      limiteUsos: cupom.limiteUsos,
      usosRealizados: cupom.usosRealizados,
      encerraAoEsgotarEstoque: cupom.encerraAoEsgotarEstoque,
    },
    produtosEscopo,
  );
  if (!vig.ok) {
    return { status: "invalido", motivo: vig.motivo ?? "Cupom indisponível." };
  }

  const pix = calcularDescontoCupom({ cupom: calc, itens, metodo: "PIX" });
  const cartao = calcularDescontoCupom({ cupom: calc, itens, metodo: "CARTAO" });
  if (!pix.aplicavel && !cartao.aplicavel) {
    return {
      status: "invalido",
      motivo: pix.motivo ?? cartao.motivo ?? "Cupom não aplicável a este carrinho.",
    };
  }

  return {
    status: "ok",
    data: {
      cupomId: cupom.id,
      codigo: cupom.codigo,
      modoAplicacao: cupom.modoAplicacao,
      descontoPix: pix.desconto,
      descontoCartao: cartao.desconto,
    },
  };
}

/** Itens precificados → forma que o cálculo de cupom consome (com categoryId). */
function itensParaCupom(itens: ItemPrecificado[]): ItemPrecificadoCupom[] {
  return itens.map((it) => ({
    productId: it.productId,
    categoryId: it.categoryId,
    precoCheio: it.precoCheio,
    precoPix: it.precoPix,
    quantidade: it.quantidade,
  }));
}

export type ValidarCupomResult =
  | {
      ok: true;
      codigo: string;
      modo: CupomCalculo["modoAplicacao"];
      descontoPix: number;
      descontoCartao: number;
    }
  | { ok: false; motivo: string };

/**
 * Valida e precifica um cupom para o carrinho (action PÚBLICA — sem auth). Recalcula
 * os preços do banco e devolve só o desconto por método + o código normalizado (não
 * vaza o cupom inteiro). O checkout REvalida depois — isto é só o preview.
 */
export async function validarCupom(
  codigo: string,
  itens: CheckoutFormInput["itens"],
): Promise<ValidarCupomResult> {
  // Cupom secreto é adivinhável por tentativa se ninguém segurar: 15/min por IP
  // deixa o cliente digitar errado à vontade e mata o script que varre palavras.
  const trava = await travaCheckout("cupom", 15, 60_000);
  if (!trava.ok) return { ok: false, motivo: trava.erro };

  // "Vazio" é só quando NÃO há itens. Shape inválido (carrinho antigo) é outro
  // caso — não dá pra mascarar de "carrinho vazio", senão o cupom fica travado.
  if (!Array.isArray(itens) || itens.length === 0) {
    return { ok: false, motivo: "Seu carrinho está vazio." };
  }
  const parsed = checkoutBaseSchema.shape.itens.safeParse(itens);
  if (!parsed.success) {
    return {
      ok: false,
      motivo: "Não foi possível ler os itens do carrinho. Atualize a página e tente de novo.",
    };
  }

  const prec = await precificarItens(parsed.data);
  if (!prec.ok) {
    return { ok: false, motivo: "Alguns itens não estão mais disponíveis." };
  }

  const r = await resolverCupom(codigo, itensParaCupom(prec.itens));
  if (r.status === "nenhum") {
    return { ok: false, motivo: "Informe um código de cupom." };
  }
  if (r.status === "invalido") return { ok: false, motivo: r.motivo };

  return {
    ok: true,
    codigo: r.data.codigo,
    modo: r.data.modoAplicacao,
    descontoPix: r.data.descontoPix,
    descontoCartao: r.data.descontoCartao,
  };
}

// ── Desconto POR ITEM: melhor entre a campanha automática e o código secreto ──

export type DescontoItem = {
  descontoCartaoUnit: number;
  descontoPixUnit: number;
  cupomId: string | null; // cupom vencedor (snapshot do OrderItem; base cartão)
  cupomCodigo: string | null;
  tipoVencedor: "CAMPANHA" | "SECRETO" | null;
  campanhaCodigo: string | null; // campanha vigente do produto, mesmo se o secreto vencer
};

/**
 * Para cada item, resolve o MAIOR desconto entre a campanha automática do produto
 * e o código secreto digitado (não acumulam). Campanha é exata por item; o código
 * secreto é calculado no carrinho inteiro (respeita pedido mínimo, modo e valor
 * fixo "uma vez") e distribuído por item proporcionalmente. Tudo por método.
 */
async function resolverDescontosPorItem(
  itens: ItemPrecificado[],
  codigoSecreto: string | null | undefined,
): Promise<DescontoItem[]> {
  // 1) Campanha por produto (distinct; getCampanhasVigentes é cacheado no request).
  const campanhaCache = new Map<string, CampanhaInfo | null>();
  for (const it of itens) {
    if (!campanhaCache.has(it.productId)) {
      campanhaCache.set(
        it.productId,
        await resolverCampanhaInfo({
          id: it.productId,
          categoryId: it.categoryId,
          precoCheio: it.precoCheio,
          descontoPixPercent: it.descontoPixPercent,
          estoqueMachos: 0,
          estoqueFemeas: 0,
        }),
      );
    }
  }

  // 2) Código secreto: total no carrinho + distribuição proporcional por item.
  let secreto: {
    cupomId: string;
    codigo: string;
    cobre: (i: ItemPrecificadoCupom) => boolean;
    cartaoTotal: number;
    pixTotal: number;
    subCheio: number;
    subPix: number;
  } | null = null;

  if (codigoSecreto && codigoSecreto.trim()) {
    const cupom = await getCupomByCodigo(normalizarCodigo(codigoSecreto));
    if (cupom && cupom.tipoCupom === "SECRETO") {
      const calc: CupomCalculo = {
        tipoValor: cupom.tipoValor,
        valor: Number(cupom.valor),
        escopo: cupom.escopo,
        modoAplicacao: cupom.modoAplicacao,
        pedidoMinimo:
          cupom.pedidoMinimo == null ? null : Number(cupom.pedidoMinimo),
        categoriaIds: cupom.categorias.map((c) => c.id),
        produtoIds: cupom.produtos.map((p) => p.id),
      };
      const produtosEscopo =
        cupom.escopo === "PRODUTOS"
          ? cupom.produtos.map((p) => ({
              tipo: p.tipo,
              estoque: p.estoque,
              estoqueMachos: p.estoqueMachos,
              estoqueFemeas: p.estoqueFemeas,
            }))
          : cupom.escopo === "CATEGORIAS"
            ? cupom.categorias.flatMap((c) => c.produtos)
            : [];
      const vig = cupomVigente(
        {
          ativo: cupom.ativo,
          validoDe: cupom.validoDe,
          validoAte: cupom.validoAte,
          limiteUsos: cupom.limiteUsos,
          usosRealizados: cupom.usosRealizados,
          encerraAoEsgotarEstoque: cupom.encerraAoEsgotarEstoque,
        },
        produtosEscopo,
      );
      if (vig.ok) {
        const itensCupom = itensParaCupom(itens);
        const cartaoTotal = calcularDescontoCupom({
          cupom: calc,
          itens: itensCupom,
          metodo: "CARTAO",
        }).desconto;
        const pixTotal = calcularDescontoCupom({
          cupom: calc,
          itens: itensCupom,
          metodo: "PIX",
        }).desconto;
        const elegiveis = itensCupom.filter((i) => itemElegivel(calc, i));
        secreto = {
          cupomId: cupom.id,
          codigo: cupom.codigo,
          cobre: (i) => itemElegivel(calc, i),
          cartaoTotal,
          pixTotal,
          subCheio: elegiveis.reduce(
            (a, i) => a + i.precoCheio * i.quantidade,
            0,
          ),
          subPix: elegiveis.reduce((a, i) => a + i.precoPix * i.quantidade, 0),
        };
      }
    }
  }

  // 3) Por item: campanha (exata) vs cota do secreto. Vence o maior, por método.
  return itens.map((it) => {
    const camp = campanhaCache.get(it.productId) ?? null;
    let campCartaoUnit = 0;
    let campPixUnit = 0;
    if (camp) {
      const promo = precoComCampanha(it.precoCheio, it.descontoPixPercent, camp);
      campCartaoUnit = Math.max(0, round2(it.precoCheio - promo.precoPromoCheio));
      campPixUnit = Math.max(0, round2(it.precoPix - promo.precoPromoPix));
    }

    let secCartaoUnit = 0;
    let secPixUnit = 0;
    if (
      secreto &&
      secreto.cobre({
        productId: it.productId,
        categoryId: it.categoryId,
        precoCheio: it.precoCheio,
        precoPix: it.precoPix,
        quantidade: it.quantidade,
      })
    ) {
      const linhaCheio = it.precoCheio * it.quantidade;
      const linhaPix = it.precoPix * it.quantidade;
      const cotaCartao =
        secreto.subCheio > 0
          ? (secreto.cartaoTotal * linhaCheio) / secreto.subCheio
          : 0;
      const cotaPix =
        secreto.subPix > 0 ? (secreto.pixTotal * linhaPix) / secreto.subPix : 0;
      secCartaoUnit = it.quantidade > 0 ? round2(cotaCartao / it.quantidade) : 0;
      secPixUnit = it.quantidade > 0 ? round2(cotaPix / it.quantidade) : 0;
    }

    const descontoCartaoUnit = Math.max(campCartaoUnit, secCartaoUnit);
    const descontoPixUnit = Math.max(campPixUnit, secPixUnit);

    // Cupom vencedor para o snapshot (base cartão; se cartão não desconta, usa Pix).
    let cupomId: string | null = null;
    let cupomCodigo: string | null = null;
    let tipoVencedor: "CAMPANHA" | "SECRETO" | null = null;
    const escolher = (campVal: number, secVal: number) => {
      if (campVal <= 0 && secVal <= 0) return;
      if (campVal >= secVal && camp) {
        cupomId = camp.cupomId;
        cupomCodigo = camp.codigo;
        tipoVencedor = "CAMPANHA";
      } else if (secreto) {
        cupomId = secreto.cupomId;
        cupomCodigo = secreto.codigo;
        tipoVencedor = "SECRETO";
      }
    };
    if (descontoCartaoUnit > 0) escolher(campCartaoUnit, secCartaoUnit);
    else if (descontoPixUnit > 0) escolher(campPixUnit, secPixUnit);

    return {
      descontoCartaoUnit,
      descontoPixUnit,
      cupomId,
      cupomCodigo,
      tipoVencedor,
      campanhaCodigo: camp?.codigo ?? null,
    };
  });
}

// ── Resolução ÚNICA do carrinho (preço efetivo no servidor) ───────────────────
// Reusada pelo carrinho e pelo resumo do checkout. O preço NUNCA vem do client: a
// campanha automática + o código secreto são recalculados do banco aqui.

export type LinhaCarrinhoResolvida = {
  produtoId: string;
  composicao: CheckoutInput["itens"][number]["composicao"];
  quantidade: number;
  precoCheioBase: number; // sem campanha (para o "de/por")
  precoPixBase: number;
  precoCheioEfetivo: number; // com campanha/cupom (cartão)
  precoPixEfetivo: number; // com campanha/cupom (Pix; = cheio no preço único)
  descontoPercent: number; // p/ badge "-X% OFF"
  cupomCodigo: string | null;
  tipoCupomVencedor: "CAMPANHA" | "SECRETO" | null;
};

export type CarrinhoResolvido = {
  linhas: LinhaCarrinhoResolvida[];
  subtotalCheioBase: number;
  subtotalPixBase: number;
  subtotalCheioEfetivo: number;
  subtotalPixEfetivo: number;
  // Config da loja que o carrinho/checkout precisam (descem do servidor).
  maxPeixesFreteAuto: number;
  freteGratis: { ativo: boolean; acimaDe: number | null };
  freteGratisCampanha: FreteGratisCampanha | null;
};

/**
 * Resolve, no servidor, o preço efetivo de cada item (campanha automática + código
 * secreto, vence o maior por item) + os subtotais. Linhas na MESMA ordem do input
 * (o client casa por índice). Retorna null se algum item sumiu do catálogo.
 */
export async function resolverItensCarrinho(
  itens: CheckoutFormInput["itens"],
  codigoSecreto?: string | null,
): Promise<CarrinhoResolvido | null> {
  const parsed = checkoutBaseSchema.shape.itens.safeParse(itens);
  if (!parsed.success) return null;
  const prec = await precificarItens(parsed.data);
  if (!prec.ok) return null;

  const desc = await resolverDescontosPorItem(prec.itens, codigoSecreto);
  const linhas: LinhaCarrinhoResolvida[] = prec.itens.map((it, i) => {
    const d = desc[i];
    const precoCheioEfetivo = round2(Math.max(0, it.precoCheio - d.descontoCartaoUnit));
    const precoPixEfetivo = round2(Math.max(0, it.precoPix - d.descontoPixUnit));
    // Campanha só no Pix não baixa o cartão: o selo mostra o desconto do Pix.
    const precoDoSelo =
      d.tipoVencedor === "CAMPANHA" && d.descontoCartaoUnit === 0
        ? precoPixEfetivo
        : precoCheioEfetivo;
    const descontoPercent =
      it.precoCheio > 0
        ? Math.round(((it.precoCheio - precoDoSelo) / it.precoCheio) * 100)
        : 0;
    return {
      produtoId: it.productId,
      composicao: it.composicao,
      quantidade: it.quantidade,
      precoCheioBase: it.precoCheio,
      precoPixBase: it.precoPix,
      precoCheioEfetivo,
      precoPixEfetivo,
      descontoPercent,
      cupomCodigo: d.cupomCodigo,
      tipoCupomVencedor: d.tipoVencedor,
    };
  });
  const soma = (f: (l: LinhaCarrinhoResolvida) => number) =>
    round2(linhas.reduce((a, l) => a + f(l) * l.quantidade, 0));
  const cfg = await getConfiguracaoLoja();
  return {
    linhas,
    subtotalCheioBase: soma((l) => l.precoCheioBase),
    subtotalPixBase: soma((l) => l.precoPixBase),
    subtotalCheioEfetivo: soma((l) => l.precoCheioEfetivo),
    subtotalPixEfetivo: soma((l) => l.precoPixEfetivo),
    maxPeixesFreteAuto: cfg.maxPeixesFreteAuto,
    freteGratis: {
      ativo: cfg.freteGratisAtivo && cfg.freteGratisAcimaDe != null,
      acimaDe: cfg.freteGratisAcimaDe,
    },
    freteGratisCampanha: freteGratisDaCampanha(
      prec.itens.map((it, i) => ({
        campanhaCodigo: desc[i].campanhaCodigo,
        quantidade: it.quantidade,
      })),
    ),
  };
}

type OrderResult =
  | { ok: true; data: OrderCriado }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

/**
 * Cria o Order do checkout público (guest) — COMPARTILHADO entre Pix e Cartão.
 *
 * Anti-fraude: o PREÇO de cada item e o FRETE são recalculados NO SERVIDOR a
 * partir do banco e da cotadora — nunca confia no que o client mandou. Cria/reusa
 * Cliente, cria Order AGUARDANDO_PAGAMENTO (sem baixar estoque — só no PAGO).
 * NÃO gera pagamento: devolve { orderId, numero, valor, pagador } pro chamador
 * (Pix ou Cartão) emitir a cobrança. Se a emissão falhar, o chamador remove o
 * pedido órfão.
 */
export async function criarOrderDoCheckout(
  input: CheckoutFormInput,
): Promise<OrderResult> {
  const parsed = checkoutSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Confira os dados do formulário.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  }
  const data = parsed.data;

  // ── 1. Recalcular preços DO BANCO (cheio + Pix) — ignora o preço do client ──
  const prec = await precificarItens(data.itens);
  if (!prec.ok) return { ok: false, error: prec.error };
  const { totalPeixes, subtotalCheio, subtotalPix } = prec;

  // Desconto por item (campanha automática × código secreto, vence o maior) —
  // recalculado no servidor. Base do snapshot/Order = cartão (cheio canônico).
  const descItens = await resolverDescontosPorItem(prec.itens, data.cupomCodigo);

  // Snapshots a persistir: precoUnitario = CHEIO (canônico). O valor efetivamente
  // cobrado por forma (Pix com desconto vs cartão cheio) vai na linha Pagamento.
  const itensData = prec.itens.map((it, i) => ({
    productId: it.productId,
    nomeProduto: it.nomeProduto,
    precoUnitario: it.precoCheio,
    quantidade: it.quantidade,
    imagemSnapshot: it.imagemSnapshot,
    composicao: it.composicao,
    qtdMachos: it.qtdMachos,
    qtdFemeas: it.qtdFemeas,
    descontoUnitario:
      descItens[i].descontoCartaoUnit > 0 ? descItens[i].descontoCartaoUnit : null,
    cupomId: descItens[i].cupomId,
    cupomCodigo: descItens[i].cupomCodigo,
  }));

  // Semana pedida para o envio. Só aceita uma das que o site OFERECE — a lista
  // é recalculada aqui, então mexer no HTML não consegue marcar uma semana fora
  // da janela (nem uma que já passou). Na retirada não faz sentido: o cliente
  // combina a hora pelo WhatsApp.
  const semanaEnvio = (() => {
    if (data.tipoEntrega === "RETIRADA") return null;
    const escolhida = (data.semanaEnvio ?? "").trim();
    if (!escolhida) return null;
    const validas = new Set(semanasDisponiveis().map((o) => o.chave));
    return validas.has(escolhida) ? semanaDaChave(escolhida) : null;
  })();

  // Desconto do pedido (por item, base cartão e Pix) — calculado já aqui pois o
  // frete grátis incide sobre o subtotal EFETIVO do cartão.
  const descontoCartao = round2(
    prec.itens.reduce(
      (a, it, i) => a + descItens[i].descontoCartaoUnit * it.quantidade,
      0,
    ),
  );
  const descontoPix = round2(
    prec.itens.reduce(
      (a, it, i) => a + descItens[i].descontoPixUnit * it.quantidade,
      0,
    ),
  );

  // ── 2. Entrega: RETIRADA (frete 0, sem transportadora) | ENVIO (cota frete) ──
  // Anti-tamper: o tipo de entrega manda. Na RETIRADA o servidor FORÇA frete 0 e
  // ignora CEP/modalidade/limite de peixes — o cliente busca presencialmente.
  const isRetirada = data.tipoEntrega === "RETIRADA";
  let frete = 0;
  let transportadora: Transportadora | null = null;
  let modalidade: "TERRESTRE" | "AEREO" | "SECO" | null = null;
  let servicoEnvioId: number | null = null;
  let servicoEnvioNome: string | null = null;

  // Carga viva manda no despacho: basta UM peixe no carrinho para tudo ir na
  // caixa de isopor pela Jadlog/aéreo. Só quando não há nada vivo é que abrimos
  // o catálogo do Melhor Envio e cobramos a cotação + taxa de embalagem.
  const temCargaViva = carrinhoTemCargaViva(prec.itens);

  if (!isRetirada && !temCargaViva) {
    // ── Carrinho 100% seco: cota tudo e valida o serviço escolhido ──
    const volumes = volumesDoCarrinhoSeco(prec.itens);
    if (volumes.length === 0) {
      // Só item DIGITAL: não despacha nada, frete 0.
      frete = 0;
    } else {
      const taxaEmbalagem = await getTaxaEmbalagemSeco();
      const cot = await cotarFreteSeco({
        cepDestino: data.cep,
        volumes,
        valorSegurado: subtotalCheio,
        taxaEmbalagem,
      });
      if (!cot.ok) {
        return { ok: false, error: cot.error };
      }
      // Anti-tamper: só vale um id que ACABAMOS de cotar. Qualquer outra coisa
      // (id inventado, preço adulterado, opção que sumiu) cai na mais barata.
      const escolhido =
        cot.data.opcoes.find((o) => o.servicoId === data.servicoEnvioId) ??
        cot.data.opcoes[0];
      frete = round2(escolhido.preco);
      transportadora = transportadoraDoServico(escolhido.empresa);
      modalidade = "SECO";
      servicoEnvioId = escolhido.servicoId;
      servicoEnvioNome = escolhido.label;
    }

    // Frete grátis vale igual no seco (mesma base do carrinho de peixe).
    const subtotalCheioEfetivoSeco = round2(subtotalCheio - descontoCartao);
    const freteGratisSeco = await getFreteGratisConfig();
    // Carrinho só da campanha segue a regra dela (unidades), e não a de valor:
    // o preço de cartão bateria o mínimo da loja antes da quantidade combinada.
    const freteCampanha = freteGratisDaCampanha(
      prec.itens.map((it, i) => ({
        campanhaCodigo: descItens[i].campanhaCodigo,
        quantidade: it.quantidade,
      })),
    );
    const ganhouFreteGratis = freteCampanha
      ? freteCampanha.ganhou
      : freteGratisSeco.ativo &&
        subtotalCheioEfetivoSeco >= (freteGratisSeco.acimaDe ?? Infinity);
    if (ganhouFreteGratis) {
      frete = 0;
    }
  } else if (!isRetirada) {
    // Acima do limite de peixes (config) → frete combinado por WhatsApp.
    const maxPeixes = await getMaxPeixesFreteAuto();
    if (totalPeixes > maxPeixes) {
      return {
        ok: false,
        error: `Pedidos acima de ${maxPeixes} peixes têm o frete calculado manualmente. Finalize no WhatsApp.`,
      };
    }

    // Frete no servidor conforme a MODALIDADE escolhida (anti-tamper).
    modalidade = data.modalidadeFrete ?? "TERRESTRE";
    if (modalidade === "AEREO") {
      // Gollog: tabela fixa por região (UF). Até 10 peixes (o >10 já barrou acima).
      const g = freteGollog(data.uf);
      if (!g) {
        return {
          ok: false,
          error:
            "Frete aéreo indisponível para essa UF. Finalize no WhatsApp para combinarmos o envio.",
        };
      }
      frete = round2(g.preco);
      transportadora = Transportadora.GOLLOG;
    } else {
      // Terrestre: re-cota Jadlog via Melhor Envio pra esse CEP + peso/caixa.
      const { pesoGramas, caixa } = calcularPesoECaixa(Math.max(1, totalPeixes));
      const cot = await cotarFrete({
        cepDestino: data.cep,
        pesoGramas,
        caixa,
        qtdPeixes: totalPeixes,
      });
      if (!cot.ok) {
        return { ok: false, error: cot.error };
      }
      const jad = cot.data.jadlog.find((j) => j.id === 4) ?? cot.data.jadlog[0];
      if (!jad) {
        return {
          ok: false,
          error:
            "Não há frete terrestre automático para esse CEP. Escolha o aéreo ou finalize no WhatsApp.",
        };
      }
      if (jad.requerAvaliacao) {
        return {
          ok: false,
          error:
            "O prazo de entrega terrestre para esse CEP exige avaliação — escolha o aéreo ou finalize no WhatsApp.",
        };
      }
      frete = round2(jad.price);
      transportadora = Transportadora.JADLOG;
    }

    // ── 2b. Frete grátis (config da loja, anti-tamper) ───────────────────────
    // Base = subtotal EFETIVO do cartão (preço cheio já com campanha/cupom) — o
    // que o cliente realmente paga. Mesma base da vitrine/carrinho/checkout.
    const subtotalCheioEfetivo = round2(subtotalCheio - descontoCartao);
    const freteGratis = await getFreteGratisConfig();
    if (
      freteGratis.ativo &&
      subtotalCheioEfetivo >= (freteGratis.acimaDe ?? Infinity)
    ) {
      frete = 0;
    }
  }

  // No Order guardamos a soma do desconto (calculada acima) e, informativo, o
  // código secreto digitado (cupomId null — a fonte de verdade é por item).
  const cupomId: string | null = null;
  const cupomCodigo: string | null = data.cupomCodigo?.trim()
    ? normalizarCodigo(data.cupomCodigo)
    : null;

  const totalCheio = round2(subtotalCheio + frete - descontoCartao);
  const totalPix = round2(subtotalPix + frete - descontoPix);

  // ── 3. Cliente (guest): cria/reusa por CPF, depois email, depois telefone ──
  const session = await auth();
  const userId = session?.user?.id ?? null;
  const cpf = data.cpfCnpj;
  const tel = data.telefone;

  // Snapshot do destinatário. Na RETIRADA não há endereço — só o cadastro mínimo
  // (nome/CPF/telefone/email); os campos de endereço ficam null.
  const endereco: EnderecoEntrega = isRetirada
    ? {
        nome: data.nome,
        cpfCnpj: cpf,
        telefone: tel,
        email: data.email,
        cep: null,
        logradouro: null,
        numero: null,
        complemento: null,
        bairro: null,
        cidade: null,
        uf: null,
      }
    : {
        nome: data.nome,
        cpfCnpj: cpf,
        telefone: tel,
        email: data.email,
        cep: data.cep,
        logradouro: data.logradouro,
        numero: data.numero,
        complemento: data.complemento || null,
        bairro: data.bairro,
        cidade: data.cidade,
        uf: data.uf.toUpperCase(),
      };

  let orderId = "";
  let numero = "";
  let reused = false;
  let clienteId = "";
  // 32 hex = 128 bits. O número do pedido é sequencial e adivinhável; este não.
  let publicToken = randomBytes(16).toString("hex");
  try {
    const created = await prisma.$transaction(async (tx) => {
      // Reuso de cliente por identidade forte → fraca (CPF, e-mail, telefone).
      const existente = await acharClienteExistente(
        { cpf, email: data.email, telefone: tel },
        tx,
      );

      // Na RETIRADA não atualiza o endereço do cliente (o form não o coleta —
      // evita apagar um endereço já salvo de um cliente recorrente).
      const dadosCliente = {
        nome: data.nome,
        telefone: tel,
        email: data.email,
        cpfCnpj: cpf,
        ...(isRetirada
          ? {}
          : {
              cep: data.cep,
              logradouro: data.logradouro,
              numero: data.numero,
              complemento: data.complemento || null,
              bairro: data.bairro,
              cidade: data.cidade,
              uf: data.uf.toUpperCase(),
            }),
      };

      const cliente = existente
        ? await tx.cliente.update({
            where: { id: existente.id },
            data: {
              ...dadosCliente,
              // só vincula user se ainda não tiver
              ...(userId && !existente.userId ? { userId } : {}),
            },
            select: { id: true },
          })
        : await tx.cliente.create({
            data: { ...dadosCliente, ...(userId ? { userId } : {}) },
            select: { id: true },
          });

      // ── Reuso do MESMO checkout (Opção A via hash de itens + comprador) ──
      // Em vez de criar um Order novo a cada tentativa/recusa, reusa um pedido
      // AGUARDANDO_PAGAMENTO recente (≤2h) do mesmo cliente com os MESMOS itens.
      // Assim, recusar e tentar de novo gera UM pedido com várias linhas
      // Pagamento — não vários pedidos órfãos. Nunca toca PAGO/ENVIADO/etc.
      const assinatura = (
        its: {
          productId: string | null;
          composicao: string | null;
          quantidade: number;
        }[],
      ) =>
        its
          .map((i) => `${i.productId ?? ""}|${i.composicao ?? ""}|${i.quantidade}`)
          .sort()
          .join(";");
      const assinaturaAtual = assinatura(itensData);

      const limite2h = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const candidatos = await tx.order.findMany({
        where: {
          clienteId: cliente.id,
          status: "AGUARDANDO_PAGAMENTO",
          criadoEm: { gte: limite2h },
        },
        orderBy: { criadoEm: "desc" },
        select: {
          id: true,
          numero: true,
          items: {
            select: { productId: true, composicao: true, quantidade: true },
          },
        },
      });
      const reusar = candidatos.find(
        (c) => assinatura(c.items) === assinaturaAtual,
      );

      if (reusar) {
        // Mesmo checkout: atualiza endereço/frete/total (anti-fraude recalculado);
        // mantém numero e os itens (snapshots iguais). A nova tentativa de
        // Pagamento é anexada depois pelo chamador (Pix/Cartão).
        const upd = await tx.order.update({
          where: { id: reusar.id },
          data: {
            enderecoEntrega: endereco as unknown as Prisma.InputJsonValue,
            tipoEntrega: data.tipoEntrega,
            transportadora,
            modalidadeFrete: modalidade,
            servicoEnvioId,
            servicoEnvioNome,
            subtotal: subtotalCheio,
            frete,
            desconto: descontoCartao,
            cupomId,
            cupomCodigo,
            total: totalCheio,
            semanaEnvio,
            // Recria os itens para refletir os descontos por item recalculados.
            items: { deleteMany: {}, create: itensData },
          },
          select: { id: true, numero: true, publicToken: true },
        });
        return { ...upd, reused: true, clienteId: cliente.id };
      }

      // Número sequencial por ano (igual ao pedido manual).
      const ano = new Date().getFullYear();
      const ultimo = await tx.order.findFirst({
        where: { ano },
        orderBy: { sequencia: "desc" },
        select: { sequencia: true },
      });
      const sequencia = (ultimo?.sequencia ?? 0) + 1;
      const num = `#${ano}-${String(sequencia).padStart(4, "0")}`;

      const novo = await tx.order.create({
        data: {
          numero: num,
          ano,
          sequencia,
          clienteId: cliente.id,
          userId: userId ?? undefined,
          status: "AGUARDANDO_PAGAMENTO", // sem baixar estoque (só no PAGO)
          formaPagamento: FormaPagamento.PIX,
          tipoEntrega: data.tipoEntrega,
          transportadora,
          servicoEnvioId,
          servicoEnvioNome,
          modalidadeFrete: modalidade,
          semanaEnvio,
          enderecoEntrega: endereco as unknown as Prisma.InputJsonValue,
          subtotal: subtotalCheio,
          frete,
          desconto: descontoCartao,
          cupomId,
          cupomCodigo,
          total: totalCheio,
          publicToken,
          items: { create: itensData },
        },
        select: { id: true, numero: true, publicToken: true },
      });
      return { ...novo, reused: false, clienteId: cliente.id };
    });
    orderId = created.id;
    numero = created.numero;
    reused = created.reused;
    clienteId = created.clienteId;
    // Pedido reusado já tinha token; o novo usa o que acabamos de gerar.
    publicToken = created.publicToken ?? publicToken;
  } catch (e) {
    console.error("[checkout] criar pedido", e);
    return { ok: false, error: "Não foi possível criar o pedido. Tente novamente." };
  }

  // A navegação anônima deste navegador passa a ter dono. Sem await: o
  // checkout não espera por rastreio, e a função nunca lança.
  void identificarVisitante(clienteId, "pedido");

  // Lead que virou pedido não deve mais gerar aviso de abandono (fire-and-forget).
  {
    const emailLead = data.email.trim().toLowerCase();
    prisma.leadCheckout
      .updateMany({
        where: {
          convertido: false,
          OR: [
            ...(emailLead ? [{ email: emailLead }] : []),
            ...(tel ? [{ telefone: tel }] : []),
          ],
        },
        data: { convertido: true },
      })
      .catch(() => {});
  }

  const partesNome = data.nome.trim().split(/\s+/);
  // Itens com o preço EFETIVO do cartão (cheio − desconto por item) p/ o
  // additional_info.items do MP. Mesma fonte do que o cartão realmente cobra.
  const itensCartao: ItemCartaoMp[] = prec.itens.map((it, i) => ({
    id: it.productId,
    title: it.nomeProduto,
    categoryId: it.categoryId,
    quantity: it.quantidade,
    unitPrice: round2(Math.max(0, it.precoCheio - descItens[i].descontoCartaoUnit)),
    pictureUrl: it.imagemSnapshot,
  }));
  return {
    ok: true,
    data: {
      orderId,
      numero,
      publicToken,
      clienteId,
      valorPix: totalPix,
      valorCartao: totalCheio,
      reused,
      tipoEntrega: data.tipoEntrega,
      pagador: {
        nome: partesNome[0],
        sobrenome: partesNome.slice(1).join(" ") || null,
        email: data.email,
        cpfCnpj: cpf,
      },
      telefone: data.telefone,
      endereco: {
        cep: data.cep,
        uf: data.uf.toUpperCase(),
        cidade: data.cidade,
        logradouro: data.logradouro,
        numero: data.numero,
      },
      itens: itensCartao,
    },
  };
}

/**
 * Pix: cria o Order (helper compartilhado) e gera a cobrança Pix. Se o MP falhar,
 * remove o pedido órfão. Devolve o QR/copia-e-cola pra tela do Pix.
 */
/**
 * Captura o LEAD do checkout (contato preenchido ANTES de pagar) para recuperação
 * de carrinho abandonado. Público (checkout é guest). Dedup por e-mail OU telefone
 * entre leads ainda não convertidos. Não notifica aqui — o cron de abandono avisa
 * se o lead não virar pedido em ~15 min. Nunca lança.
 */
export async function registrarLeadCheckout(input: {
  nome?: string;
  email?: string;
  telefone?: string;
  /** Carrinho atual. Só ids e quantidades: nome e preço saem do banco. */
  itens?: CheckoutFormInput["itens"];
  cupom?: string | null;
}): Promise<{ ok: boolean }> {
  // Lead é gravação silenciosa disparada enquanto o cliente digita: sem trava,
  // um script enche a tabela e o cron de abandono manda mensagem à toa.
  const trava = await travaCheckout("lead", 12, 60_000);
  if (!trava.ok) return { ok: false };

  try {
    const nome = (input.nome ?? "").trim() || null;
    const email = (input.email ?? "").trim().toLowerCase() || null;
    const telefone = (input.telefone ?? "").replace(/\D/g, "") || null;
    const emailOk = !!email && email.includes("@") && email.length > 4;
    const telOk = !!telefone && telefone.length >= 10;
    if (!emailOk && !telOk) return { ok: false };

    const carrinho = await carrinhoDoLead(input.itens, input.cupom);
    const visitanteId = await visitanteDoNavegador();

    const existente = await prisma.leadCheckout.findFirst({
      where: {
        convertido: false,
        OR: [
          ...(email ? [{ email }] : []),
          ...(telefone ? [{ telefone }] : []),
        ],
      },
      orderBy: { capturadoEm: "asc" },
      select: { id: true },
    });
    if (existente) {
      await prisma.leadCheckout.update({
        where: { id: existente.id },
        data: {
          ...(nome ? { nome } : {}),
          ...(email ? { email } : {}),
          ...(telefone ? { telefone } : {}),
          ...(carrinho ? { itens: carrinho.itens, valor: carrinho.valor } : {}),
          ...(visitanteId ? { visitanteId } : {}),
          // Voltou ao checkout depois de dispensado: é um abandono novo.
          dispensadoEm: null,
        },
      });
    } else {
      await prisma.leadCheckout.create({
        data: {
          nome,
          email,
          telefone,
          visitanteId,
          ...(carrinho ? { itens: carrinho.itens, valor: carrinho.valor } : {}),
        },
      });
    }
    return { ok: true };
  } catch (e) {
    console.error("[checkout] registrarLeadCheckout", e);
    return { ok: false };
  }
}

export type ItemLeadCheckout = {
  produtoId: string;
  nome: string;
  quantidade: number;
  precoPix: number;
};

/**
 * Carrinho do lead com nome e preço do banco (o client só manda ids e
 * quantidades). Mesmo preço que o resumo do checkout mostra: Pix efetivo, com
 * campanha e cupom. Null se o carrinho vier vazio ou com item que sumiu.
 */
async function carrinhoDoLead(
  itens: CheckoutFormInput["itens"] | undefined,
  cupom: string | null | undefined,
): Promise<{ itens: ItemLeadCheckout[]; valor: number } | null> {
  if (!itens?.length) return null;
  try {
    const parsed = checkoutBaseSchema.shape.itens.safeParse(itens);
    if (!parsed.success) return null;
    const prec = await precificarItens(parsed.data);
    if (!prec.ok) return null;
    const desc = await resolverDescontosPorItem(prec.itens, cupom);
    const linhas: ItemLeadCheckout[] = prec.itens.map((it, i) => ({
      produtoId: it.productId,
      nome: it.nomeProduto,
      quantidade: it.quantidade,
      precoPix: round2(Math.max(0, it.precoPix - desc[i].descontoPixUnit)),
    }));
    const valor = round2(linhas.reduce((s, l) => s + l.precoPix * l.quantidade, 0));
    return { itens: linhas, valor };
  } catch (e) {
    console.error("[checkout] carrinho do lead", e);
    return null;
  }
}

/** Visitante do rastreio deste navegador, para ligar o abandono à jornada. */
async function visitanteDoNavegador(): Promise<string | null> {
  try {
    const jar = await cookies();
    return jar.get(COOKIE_VISITANTE)?.value ?? null;
  } catch {
    return null;
  }
}

export async function criarPedidoCheckout(
  input: CheckoutFormInput,
): Promise<CheckoutResult> {
  const order = await criarOrderDoCheckout(input);
  if (!order.ok) return order;

  try {
    const pixData = await emitirPix({
      orderId: order.data.orderId,
      numero: order.data.numero,
      token: order.data.publicToken,
      valor: order.data.valorPix, // Pix cobra o total COM desconto
      pagador: order.data.pagador,
    });
    // 🛒 recuperação de venda — só na criação (não em regeneração de Pix).
    if (!order.data.reused) {
      await notificarTentativaCompra(order.data.orderId, "Pix");
    }
    return { ok: true, data: pixData };
  } catch (e) {
    console.error("[checkout] criar Pix", e);
    // Pedido recém-criado sem pagamento → remove pra não poluir o admin. Pedido
    // REUSADO não se apaga (tem tentativas anteriores); a varredura limpa depois.
    if (!order.data.reused) {
      await prisma.order
        .delete({ where: { id: order.data.orderId } })
        .catch(() => {});
    }
    return {
      ok: false,
      error:
        e instanceof Error ? e.message : "Não foi possível gerar o Pix agora.",
    };
  }
}

export type CheckoutProResult =
  | { ok: true; initPoint: string; numero: string }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

/**
 * Checkout Pro (Wallet): cria/reusa o Order (helper compartilhado) e cria uma
 * preference no MP com o valor DO BANCO (cartão cheio) + external_reference =
 * orderId. Devolve o init_point pro client redirecionar ao ambiente do MP. A
 * confirmação vem do WEBHOOK (nunca da back_url). Pedido fica AGUARDANDO até lá.
 */
export async function iniciarCheckoutPro(
  input: CheckoutFormInput,
): Promise<CheckoutProResult> {
  const order = await criarOrderDoCheckout(input);
  if (!order.ok) {
    return { ok: false, error: order.error, fieldErrors: order.fieldErrors };
  }

  const { orderId, numero, valorCartao, pagador, itens } = order.data;
  const numeroLimpo = numero.replace(/^#/, "");

  // Itens da preference = itens do pedido (preço efetivo do cartão) + frete como
  // linha separada, pra a soma bater exatamente com o total do banco (valorCartao).
  const somaItens = round2(
    itens.reduce((a, it) => a + it.unitPrice * it.quantity, 0),
  );
  const frete = round2(valorCartao - somaItens);
  const itensPref = [
    ...itens.map((it) => ({
      id: it.id,
      title: it.title,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
    })),
    ...(frete > 0
      ? [{ id: "frete", title: "Frete", quantity: 1, unitPrice: frete }]
      : []),
  ];

  try {
    const provider = getPaymentProvider(ProviderPagamento.MERCADO_PAGO);
    const pref = await provider.criarPreferencia({
      orderId,
      itens: itensPref,
      pagador,
      backUrls: {
        success: `${SITE_URL}/pedido/${numeroLimpo}/analise`,
        pending: `${SITE_URL}/pedido/${numeroLimpo}/analise`,
        failure: `${SITE_URL}/pedido/${numeroLimpo}/falha`,
      },
    });
    if (!pref.initPoint) {
      // Sem init_point não há pra onde mandar o cliente → remove o órfão recém-criado.
      await registrarFalhaCartao({
        etapa: "COBRANCA",
        provider: ProviderPagamento.MERCADO_PAGO,
        mensagem: "Mercado Pago não devolveu o link do checkout",
        valor: order.data.valorCartao,
        numero,
        email: input.email ?? null,
        telefone: input.telefone ?? null,
        fluxo: "checkout-pro",
      });
      if (!order.data.reused) {
        await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
      }
      return {
        ok: false,
        error: "Não foi possível iniciar o pagamento no Mercado Pago.",
      };
    }
    if (!order.data.reused) {
      await notificarTentativaCompra(orderId, "Cartão (Mercado Pago)");
    }
    return { ok: true, initPoint: pref.initPoint, numero };
  } catch (e) {
    console.error("[checkout] checkout pro", e);
    // Sem orderId: o pedido recém-criado é apagado logo abaixo.
    await registrarFalhaCartao({
      etapa: "COBRANCA",
      provider: ProviderPagamento.MERCADO_PAGO,
      mensagem: e instanceof Error ? e.message : String(e),
      valor: order.data.valorCartao,
      numero,
      email: input.email ?? null,
      telefone: input.telefone ?? null,
      fluxo: "checkout-pro",
    });
    if (!order.data.reused) {
      await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
    }
    return {
      ok: false,
      error:
        e instanceof Error
          ? e.message
          : "Não foi possível iniciar o pagamento no Mercado Pago.",
    };
  }
}

/**
 * Poll do status do pedido a partir do BANCO (o webhook é quem confirma o
 * pagamento e atualiza o status). NÃO chama o MP — público, leve, idempotente.
 * `pago` cobre PAGO e os status posteriores (ENVIADO/ENTREGUE).
 * `cartaoRecusado`: o último cartão foi recusado (a tela de análise usa para
 * não deixar o cliente esperando uma aprovação que não vem).
 */
export async function consultarStatusPedido(
  numero: string,
): Promise<{ pago: boolean; status: OrderStatus; cartaoRecusado: boolean } | null> {
  const order = await prisma.order.findUnique({
    where: { numero },
    select: {
      status: true,
      pagamentos: {
        where: { metodo: MetodoPagamento.CARTAO },
        orderBy: { criadoEm: "desc" },
        take: 1,
        select: { status: true },
      },
    },
  });
  if (!order) return null;
  const pago =
    order.status === "PAGO" ||
    order.status === "ENVIADO" ||
    order.status === "ENTREGUE";
  return {
    pago,
    status: order.status,
    cartaoRecusado: !pago && order.pagamentos[0]?.status === "RECUSADO",
  };
}

/**
 * Gera um novo Pix para um pedido que ainda aguarda pagamento (Pix anterior
 * expirou). Reusa o cliente/endereço/total do pedido — não recria o Order.
 */
export async function gerarNovoPix(numero: string): Promise<CheckoutResult> {
  const trava = await travaCheckout("pix", 10, 60_000);
  if (!trava.ok) return { ok: false, error: trava.erro };

  const order = await prisma.order.findUnique({
    where: { numero },
    select: {
      id: true,
      numero: true,
      publicToken: true,
      total: true,
      frete: true,
      status: true,
      cupomCodigo: true,
      enderecoEntrega: true,
      items: {
        select: { productId: true, composicao: true, quantidade: true },
      },
    },
  });
  if (!order) return { ok: false, error: "Pedido não encontrado." };
  if (order.status !== "AGUARDANDO_PAGAMENTO") {
    return {
      ok: false,
      error: "Este pedido não está mais aguardando pagamento.",
    };
  }

  // Recalcula o total PIX (com desconto) dos itens do pedido + frete salvo. O
  // Order.total guarda o CHEIO (cartão); o Pix cobra o descontado. Reaplica o
  // cupom salvo (se ainda vigente) sobre o preço Pix.
  const prec = await precificarItens(
    order.items
      .filter((it) => it.productId)
      .map((it) => ({
        produtoId: it.productId as string,
        composicao: it.composicao,
        quantidade: it.quantidade,
      })),
  );
  let valorPix: number;
  if (prec.ok) {
    // Reaplica campanha (automática) + código secreto salvo, por item, no Pix.
    const descItens = await resolverDescontosPorItem(
      prec.itens,
      order.cupomCodigo,
    );
    const descontoPix = round2(
      prec.itens.reduce(
        (a, it, i) => a + descItens[i].descontoPixUnit * it.quantidade,
        0,
      ),
    );
    valorPix = round2(prec.subtotalPix + Number(order.frete) - descontoPix);
  } else {
    valorPix = Number(order.total);
  }

  const end = order.enderecoEntrega as unknown as EnderecoEntrega;
  const partes = (end.nome ?? "").trim().split(/\s+/);
  try {
    const pixData = await emitirPix({
      orderId: order.id,
      numero: order.numero,
      token: order.publicToken ?? undefined,
      valor: valorPix,
      pagador: {
        nome: partes[0],
        sobrenome: partes.slice(1).join(" ") || null,
        email: end.email ?? "",
        cpfCnpj: end.cpfCnpj,
      },
    });
    return { ok: true, data: pixData };
  } catch (e) {
    console.error("[checkout] gerar novo Pix", e);
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Não foi possível gerar o Pix.",
    };
  }
}

// ── Precificação do checkout (exibição: servidor é a fonte da verdade) ───────

export type CheckoutPrecoLinha = {
  produtoId: string;
  composicao: CheckoutInput["itens"][number]["composicao"];
  precoCheio: number;
  precoPix: number;
};

export type CheckoutPreco = {
  itens: CheckoutPrecoLinha[];
  subtotalCheio: number;
  subtotalPix: number;
  descontoPixPercentMax: number; // p/ o selo "no Pix • X% OFF"
};

/**
 * Preços autoritativos do carrinho (cheio + Pix), p/ o resumo do checkout mostrar
 * os DOIS totais corretos por aba. Não confia no client — recalcula do banco.
 * Devolve null se algum item sumiu (o cliente revê o carrinho).
 */
export async function precificarCheckout(
  itens: CheckoutFormInput["itens"],
): Promise<CheckoutPreco | null> {
  const parsed = checkoutBaseSchema.shape.itens.safeParse(itens);
  if (!parsed.success) return null;
  const prec = await precificarItens(parsed.data);
  if (!prec.ok) return null;
  return {
    itens: prec.itens.map((it) => ({
      produtoId: it.productId,
      composicao: it.composicao,
      precoCheio: it.precoCheio,
      precoPix: it.precoPix,
    })),
    subtotalCheio: prec.subtotalCheio,
    subtotalPix: prec.subtotalPix,
    descontoPixPercentMax: prec.itens.reduce(
      (m, it) => Math.max(m, it.descontoPixPercent),
      0,
    ),
  };
}

// ── Cartão de crédito ────────────────────────────────────────────────────────

export type CartaoInput = {
  token: string;
  paymentMethodId: string;
  issuerId: string | null;
  installments: number;
  // Device fingerprint do MP (window.MP_DEVICE_SESSION_ID), capturado no Brick.
  // Vai no header X-meli-session-id — sem ele o antifraude do MP recusa.
  deviceId?: string | null;
  // payer exatamente como o Brick devolveu (não reordenar/substituir): o
  // identification (CPF) é o que o cliente digitou no formulário seguro do MP.
  payer?: {
    email?: string | null;
    identification?: { type?: string | null; number?: string | null } | null;
  } | null;
};

export type CartaoDesfecho =
  | { resultado: "aprovado"; numero: string; token?: string }
  | { resultado: "analise"; numero: string; token?: string }
  | { resultado: "recusado"; mensagem: string }
  // 3DS: o banco quer autenticar o cliente antes de decidir. O navegador abre o
  // desafio e depois chama finalizarDesafio3ds com o paymentId.
  | {
      resultado: "desafio";
      numero: string;
      paymentId: string;
      externalResourceUrl: string;
      creq: string;
    }
  | {
      resultado: "erro";
      mensagem: string;
      fieldErrors?: Record<string, string[]>;
    };

/**
 * Teto de parcelas = min(12, menor parcelasMax entre os produtos do carrinho).
 * Calculado NO SERVIDOR — alimenta o Brick (maxInstallments) e valida a tentativa
 * (anti-tamper). Sem produtos → 1.
 */
export async function calcularTetoParcelas(
  produtoIds: string[],
): Promise<number> {
  const ids = [...new Set((produtoIds ?? []).filter(Boolean))];
  if (ids.length === 0) return 1;
  const prods = await prisma.product.findMany({
    where: { id: { in: ids } },
    select: { parcelasMax: true },
  });
  if (prods.length === 0) return 1;
  const menor = Math.min(...prods.map((p) => p.parcelasMax));
  return Math.max(1, Math.min(TETO_PARCELAS, menor));
}

/**
 * Cartão: cria o Order (helper compartilhado) e cobra no cartão com o TOKEN
 * (gerado no navegador pelo Brick — o servidor nunca vê PAN/CVV). Três desfechos
 * (status sempre da API do MP):
 *  - approved → grava Pagamento PAGO + transiciona o pedido (baixa com trava;
 *    o webhook depois não baixa de novo). Devolve "aprovado".
 *  - in_process → grava Pagamento EM_ANALISE, pedido segue AGUARDANDO (sem baixa);
 *    devolve "analise" (o webhook confirma depois).
 *  - rejected → grava Pagamento RECUSADO, pedido segue aguardando; devolve
 *    "recusado" + mensagem amigável (deixa tentar de novo).
 */
export async function pagarComCartao(
  input: CheckoutFormInput,
  cartao: CartaoInput,
): Promise<CartaoDesfecho> {
  // 6 tentativas por minuto: recusa legítima o cliente repete uma ou duas vezes,
  // fraudador testando lista de cartões precisa de muito mais. É a trava que
  // impede a loja de virar validador de cartão roubado.
  // Toda saída antes de cobrar deixa rastro: o cliente vê o erro, mas sem
  // isto o dono não via nada (e "o cartão não funciona" ficava sem explicação).
  const barrado = async (motivo: string, mensagem: string) => {
    await registrarFalhaCartao({
      etapa: "VALIDACAO",
      provider: ProviderPagamento.MERCADO_PAGO,
      mensagem: motivo === mensagem ? motivo : `${motivo}: ${mensagem}`,
      parcelas: Number(cartao.installments) || null,
      deviceOk: !!cartao.deviceId,
      email: input.email ?? null,
      telefone: input.telefone ?? null,
      fluxo: "checkout",
    });
    return { resultado: "erro" as const, mensagem };
  };

  const trava = await travaCheckout("cartao", 6, 60_000);
  if (!trava.ok) return barrado("limite de tentativas", trava.erro);

  // Valida o parcelamento ANTES de criar o pedido (anti-tamper, evita órfão).
  const parcelas = Number(cartao.installments);
  const teto = await calcularTetoParcelas(
    (input.itens ?? []).map((i) => i.produtoId),
  );
  if (!Number.isInteger(parcelas) || parcelas < 1 || parcelas > teto) {
    return barrado(
      `parcelas ${cartao.installments} fora do teto ${teto}`,
      "Opção de parcelamento inválida.",
    );
  }
  if (!cartao.token || !cartao.paymentMethodId) {
    return barrado(
      `token ${cartao.token ? "ok" : "vazio"}, bandeira ${cartao.paymentMethodId || "vazia"}`,
      "Dados do cartão incompletos.",
    );
  }

  const order = await criarOrderDoCheckout(input);
  if (!order.ok) {
    const campos = Object.keys(order.fieldErrors ?? {});
    await barrado(
      `pedido não criado${campos.length ? ` (campos: ${campos.join(", ")})` : ""}`,
      order.error,
    );
    return {
      resultado: "erro",
      mensagem: order.error,
      fieldErrors: order.fieldErrors,
    };
  }
  const {
    orderId,
    numero,
    valorCartao: valor,
    pagador,
    clienteId,
    publicToken,
  } = order.data; // cartão cobra o CHEIO

  // Histórico do comprador para o antifraude do MP. Cliente com cadastro antigo
  // e compra anterior aprovada é tratado como risco baixo — sem isso todo pedido
  // chega lá como "primeira compra de um desconhecido". Nunca trava o pagamento.
  const historico = await (async () => {
    try {
      const [cli, anterior] = await Promise.all([
        prisma.cliente.findUnique({
          where: { id: clienteId },
          select: { criadoEm: true },
        }),
        prisma.order.findFirst({
          where: {
            clienteId,
            id: { not: orderId },
            status: { in: ["PAGO", "ENVIADO", "ENTREGUE"] },
          },
          orderBy: { criadoEm: "desc" },
          select: { criadoEm: true },
        }),
      ]);
      return {
        cadastradoEm: cli?.criadoEm ?? null,
        ultimaCompraEm: anterior?.criadoEm ?? null,
        primeiraCompra: !anterior,
      };
    } catch {
      return null;
    }
  })();

  // payer fiel ao Brick: usa o e-mail/CPF que vieram do formulário seguro do MP;
  // só cai no checkout se o Brick não devolver (ex.: campo oculto).
  const emailPagador = cartao.payer?.email || pagador.email;
  const cpfPagador =
    cartao.payer?.identification?.number || pagador.cpfCnpj;

  // Cobrança no cartão (fora de transação de DB, igual ao Pix). O token vai UMA
  // vez ao /v1/payments; numa nova tentativa o Brick gera token novo.
  let pago;
  try {
    const provider = getPaymentProvider(ProviderPagamento.MERCADO_PAGO);
    // TEMP (diagnóstico antifraude): registra se o Device ID chegou do Brick.
    // Sem dado sensível — só "ok"/"VAZIO". Remover após validar a captura.
    console.warn(
      `[cartao] deviceId ${cartao.deviceId ? "ok" : "VAZIO"} pedido=${numero}`,
    );
    pago = await provider.criarPagamentoCartao({
      orderId,
      valor,
      descricao: `Pedido ${numero} — Guppy de Linhagem`,
      token: cartao.token,
      paymentMethodId: cartao.paymentMethodId,
      issuerId: cartao.issuerId,
      installments: parcelas,
      // Device ID + dados completos do pagador/entrega/itens p/ o antifraude do MP.
      deviceId: cartao.deviceId ?? null,
      pagador: {
        email: emailPagador,
        cpfCnpj: cpfPagador,
        nome: pagador.nome,
        sobrenome: pagador.sobrenome,
        telefone: order.data.telefone,
      },
      // shipments.receiver_address = onde o cliente recebe. Na RETIRADA é a loja
      // (não manda shipments vazio); no ENVIO é o endereço do cliente. O endereço
      // do PAGADOR (payer.address) só existe no envio — na retirada fica omitido.
      endereco:
        order.data.tipoEntrega === "RETIRADA"
          ? LOJA_ENDERECO
          : order.data.endereco,
      payerAddress:
        order.data.tipoEntrega === "RETIRADA" ? null : order.data.endereco,
      envio: { localPickup: order.data.tipoEntrega === "RETIRADA" },
      itens: order.data.itens,
      historico,
    });
  } catch (e) {
    console.error("[checkout] cobrar cartão", e);
    // Deixa rastro: aqui não nasce linha de Pagamento (o gateway não chegou a
    // criar nada), e sem isso a falha sumiria — foi o que aconteceu quando um
    // cliente avisou que "deu recusado" e não havia o que investigar.
    await registrarFalhaCartao({
      etapa: "COBRANCA",
      provider: ProviderPagamento.MERCADO_PAGO,
      mensagem: e instanceof Error ? e.message : String(e),
      valor,
      parcelas,
      deviceOk: !!cartao.deviceId,
      orderId,
      numero,
      email: emailPagador,
      telefone: order.data.telefone,
      fluxo: "checkout",
    });
    // Erro de comunicação → sem pagamento. Remove só se foi recém-criado; pedido
    // REUSADO (com tentativas anteriores) não se apaga — a varredura limpa depois.
    if (!order.data.reused) {
      await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
    }
    return {
      resultado: "erro",
      mensagem:
        e instanceof Error ? e.message : "Não foi possível processar o cartão.",
    };
  }

  // Grava a linha Pagamento em TODOS os casos (PAGO/EM_ANALISE/RECUSADO).
  try {
    await gravarPagamentoCartao({
      orderId,
      status: pago.status,
      valor,
      externalId: pago.externalId,
      parcelas: pago.parcelas,
      bandeira: pago.bandeira,
      // Só motivo da recusa (não sensível). NUNCA token/PAN/CVV.
      // TEMP (diagnóstico): deviceId só como "ok"/"vazio" — nunca o valor.
      payloadRaw: {
        statusDetail: pago.statusDetail,
        deviceId: cartao.deviceId ? "ok" : "vazio",
      },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { mpPaymentId: pago.externalId, parcelas: pago.parcelas },
    });
  } catch (e) {
    console.error("[checkout] gravar Pagamento cartão", e);
  }

  // ── Desfechos ──
  // 3DS antes de tudo: não é aprovado nem recusado ainda — o cliente precisa
  // autenticar no banco. O pedido segue AGUARDANDO; quem fecha é o retorno do
  // desafio (finalizarDesafio3ds) ou o webhook.
  if (pago.threeDs) {
    return {
      resultado: "desafio",
      numero,
      paymentId: pago.externalId,
      externalResourceUrl: pago.threeDs.externalResourceUrl,
      creq: pago.threeDs.creq,
    };
  }

  if (pago.status === StatusPagamento.PAGO) {
    // approved já vem na hora → transiciona aqui (trava evita baixa dupla quando
    // o webhook chegar com a mesma aprovação).
    let baixou = false;
    try {
      const res = await prisma.$transaction((tx) =>
        transicionarParaPago(tx, orderId),
      );
      baixou = res.baixou;
      revalidatePath("/admin/produtos");
      revalidatePath("/admin/pedidos");
    } catch (e) {
      console.error("[checkout] transicionar cartão aprovado", e);
    }
    // 💰 só na PRIMEIRA confirmação (trava estoqueBaixado) — evita duplicar com
    // o webhook que chega depois com a mesma aprovação.
    if (baixou) {
      await notificarPedidoPago(orderId, {
        provider: ProviderPagamento.MERCADO_PAGO,
        metodo: MetodoPagamento.CARTAO,
      });
    }
    return { resultado: "aprovado", numero, token: publicToken };
  }

  if (pago.status === StatusPagamento.EM_ANALISE) {
    // Cartão em processamento → mesmo gatilho de acompanhamento da tentativa.
    if (!order.data.reused) {
      await notificarTentativaCompra(orderId, "Cartão (em análise)");
    }
    return { resultado: "analise", numero, token: publicToken };
  }

  // RECUSADO (ou qualquer não-pago): pedido segue aguardando; tenta de novo.
  // Avisa o dono na hora — é venda escapando, e o cliente costuma estar com o
  // WhatsApp na mão. O webhook do MP também notifica, mas só quando chega.
  await registrarFalhaCartao({
    etapa: "RECUSA",
    provider: ProviderPagamento.MERCADO_PAGO,
    mensagem: mensagemRecusa(pago.statusDetail),
    statusDetail: pago.statusDetail,
    valor,
    parcelas: pago.parcelas,
    deviceOk: !!cartao.deviceId,
    orderId,
    numero,
    email: emailPagador,
    telefone: order.data.telefone,
    fluxo: "checkout",
    pagamentoExternoId: pago.externalId,
  });
  return { resultado: "recusado", mensagem: mensagemRecusa(pago.statusDetail) };
}

/**
 * Fecha o pagamento depois do desafio 3DS. O navegador avisa quando o banco
 * terminou, mas o desfecho REAL só a API do MP conhece — então consultamos e
 * aplicamos o mesmo tratamento do fluxo normal (baixa de estoque com trava,
 * notificação). Idempotente: se o webhook chegar antes, a trava impede baixa
 * dupla. Pública porque o checkout é guest; só aceita um paymentId e nada mais.
 */
export async function finalizarDesafio3ds(
  paymentId: string,
): Promise<CartaoDesfecho> {
  const id = (paymentId ?? "").trim();
  if (!/^\d+$/.test(id)) {
    return { resultado: "erro", mensagem: "Pagamento inválido." };
  }

  let consulta;
  try {
    const provider = getPaymentProvider(ProviderPagamento.MERCADO_PAGO);
    consulta = await provider.consultarPagamento(id);
  } catch (e) {
    console.error("[checkout] consultar 3ds", e);
    await registrarFalhaCartao({
      etapa: "COBRANCA",
      provider: ProviderPagamento.MERCADO_PAGO,
      mensagem: `consulta após o 3DS falhou: ${e instanceof Error ? e.message : String(e)}`,
    });
    return {
      resultado: "erro",
      mensagem: "Não conseguimos confirmar o pagamento. Aguarde alguns instantes.",
    };
  }

  const orderId = consulta.externalReference;
  if (!orderId) {
    return { resultado: "erro", mensagem: "Pedido não encontrado." };
  }

  const pedido = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      numero: true,
      publicToken: true,
      tipo: true,
      cliente: { select: { email: true, telefone: true } },
    },
  });
  const numero = pedido?.numero ?? "";
  const publicToken = pedido?.publicToken ?? undefined;

  // Espelha o status no Pagamento já gravado (o webhook faz o mesmo; os dois
  // convergem no mesmo estado).
  await prisma.pagamento
    .updateMany({
      where: { externalId: consulta.externalId },
      data: { status: consulta.status },
    })
    .catch(() => {});

  if (consulta.status === StatusPagamento.PAGO) {
    let baixou = false;
    try {
      const res = await prisma.$transaction((tx) =>
        transicionarParaPago(tx, orderId),
      );
      baixou = res.baixou;
      revalidatePath("/admin/produtos");
      revalidatePath("/admin/pedidos");
    } catch (e) {
      console.error("[checkout] transicionar 3ds aprovado", e);
    }
    if (baixou) {
      await notificarPedidoPago(orderId, {
        provider: ProviderPagamento.MERCADO_PAGO,
        metodo: MetodoPagamento.CARTAO,
      });
    }
    return { resultado: "aprovado", numero, token: publicToken };
  }

  if (consulta.status === StatusPagamento.EM_ANALISE) {
    return { resultado: "analise", numero, token: publicToken };
  }
  if (consulta.status === StatusPagamento.PENDENTE) {
    // Ainda processando do lado do banco: o webhook fecha. Manda pra tela de
    // acompanhamento em vez de dizer que recusou.
    return { resultado: "analise", numero, token: publicToken };
  }

  // Recusado depois do desafio. O webhook registra o mesmo pagamento; o id
  // do gateway faz a segunda chamada virar no-op.
  await registrarFalhaCartao({
    etapa: "RECUSA",
    provider: ProviderPagamento.MERCADO_PAGO,
    mensagem: "recusado depois da autenticação 3DS",
    statusDetail: consulta.statusDetail ?? null,
    valor: consulta.valor ?? null,
    parcelas: consulta.parcelas ?? null,
    // A action gravou no Pagamento se o fingerprint chegou ("ok"/"vazio").
    deviceOk: await prisma.pagamento
      .findFirst({
        where: { externalId: consulta.externalId },
        select: { payloadRaw: true },
      })
      .then(
        (p) => (p?.payloadRaw as { deviceId?: string } | null)?.deviceId === "ok",
      )
      .catch(() => false),
    orderId,
    numero: numero || null,
    email: pedido?.cliente?.email ?? null,
    telefone: pedido?.cliente?.telefone ?? null,
    fluxo: pedido?.tipo === "COBRANCA" ? "cobranca" : "checkout",
    pagamentoExternoId: consulta.externalId,
  });
  return {
    resultado: "recusado",
    mensagem: "A autenticação com o banco não foi concluída. Tente de novo ou use o Pix.",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PagBank — 2º adquirente, ESCOPO CARD-ONLY via CHECKOUT HOSPEDADO. Existe pra
// recuperar cartão recusado pela antifraude do MP. O cliente digita o cartão na
// PÁGINA do PagBank (que cuida de criptografia, 3DS e antifraude) e volta pra cá;
// a confirmação vem do WEBHOOK. Pix é sempre do MP e boleto foi descontinuado.
// Reusa o MESMO criarOrderDoCheckout (pedido/preço/frete recalculados no servidor).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Checkout hospedado do PagBank (cartão): cria/reusa o Order e cria um checkout no
 * PagBank RESTRITO a cartão, com o valor DO BANCO (cartão cheio) + reference_id =
 * orderId. Devolve o link (initPoint) pro client redirecionar à página do PagBank.
 * A confirmação vem do WEBHOOK (nunca do retorno). Pedido fica AGUARDANDO até lá.
 */
export async function iniciarCheckoutPagbank(
  input: CheckoutFormInput,
): Promise<CheckoutProResult> {
  const order = await criarOrderDoCheckout(input);
  if (!order.ok) {
    return { ok: false, error: order.error, fieldErrors: order.fieldErrors };
  }

  const { orderId, numero, valorCartao, pagador, itens } = order.data;
  const numeroLimpo = numero.replace(/^#/, "");

  // Itens do checkout = itens do pedido (preço efetivo do cartão) + frete como
  // linha separada, pra a soma bater exatamente com o total do banco (valorCartao).
  const somaItens = round2(
    itens.reduce((a, it) => a + it.unitPrice * it.quantity, 0),
  );
  const frete = round2(valorCartao - somaItens);
  const itensPref = [
    ...itens.map((it) => ({
      id: it.id,
      title: it.title,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
    })),
    ...(frete > 0
      ? [{ id: "frete", title: "Frete", quantity: 1, unitPrice: frete }]
      : []),
  ];

  // Teto de parcelas (min 12 × menor parcelasMax do carrinho) → payment_methods_configs.
  const teto = await calcularTetoParcelas(
    (input.itens ?? []).map((i) => i.produtoId),
  );

  try {
    const provider = getPaymentProvider(ProviderPagamento.PAGBANK);
    const pref = await provider.criarPreferencia({
      orderId,
      itens: itensPref,
      pagador,
      backUrls: {
        success: `${SITE_URL}/pedido/${numeroLimpo}/analise`,
        pending: `${SITE_URL}/pedido/${numeroLimpo}/analise`,
        failure: `${SITE_URL}/pedido/${numeroLimpo}/falha`,
      },
      installmentsLimit: teto,
    });
    if (!pref.initPoint) {
      // Sem link não há pra onde mandar o cliente → remove o órfão recém-criado.
      await registrarFalhaCartao({
        etapa: "COBRANCA",
        provider: ProviderPagamento.PAGBANK,
        mensagem: "PagBank não devolveu o link do checkout",
        valor: order.data.valorCartao,
        numero,
        email: input.email ?? null,
        telefone: input.telefone ?? null,
        fluxo: "pagbank",
      });
      if (!order.data.reused) {
        await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
      }
      return {
        ok: false,
        error: "Não foi possível iniciar o pagamento no PagBank.",
      };
    }
    if (!order.data.reused) {
      await notificarTentativaCompra(orderId, "Cartão (PagBank)");
    }
    return { ok: true, initPoint: pref.initPoint, numero };
  } catch (e) {
    console.error("[checkout] checkout pagbank", e);
    await registrarFalhaCartao({
      etapa: "COBRANCA",
      provider: ProviderPagamento.PAGBANK,
      mensagem: e instanceof Error ? e.message : String(e),
      valor: order.data.valorCartao,
      numero,
      email: input.email ?? null,
      telefone: input.telefone ?? null,
      fluxo: "pagbank",
    });
    if (!order.data.reused) {
      await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
    }
    return {
      ok: false,
      error:
        e instanceof Error
          ? e.message
          : "Não foi possível iniciar o pagamento no PagBank.",
    };
  }
}

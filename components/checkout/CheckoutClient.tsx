"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, type SubmitErrorHandler } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  AlertTriangle,
  Clock,
  CreditCard,
  Loader2,
  MapPin,
  Plane,
  QrCode,
  ShoppingCart,
  Tag,
  Truck,
  Wallet,
  X,
} from "lucide-react";
import { WhatsAppIcon } from "@/components/icons/WhatsAppIcon";
import { formatBRL } from "@/lib/utils/format";
import {
  trackBeginCheckout,
  trackAddPaymentInfo,
  type AnalyticsItem,
} from "@/lib/analytics";
import {
  whatsappLink,
  freteGollog,
  RETIRADA_INSTRUCOES_PADRAO,
} from "@/lib/constants";
import { checkoutBaseSchema, refineEntrega } from "@/lib/validations/checkout";
import { carrinhoSoSeco } from "@/lib/frete-tipos";
import {
  useCart,
  selectTotalPeixes,
  selectSubtotalPix,
  selectSubtotalCheio,
} from "@/lib/stores/cart";
import {
  criarPedidoCheckout,
  registrarLeadCheckout,
  pagarComCartao,
  finalizarDesafio3ds,
  iniciarCheckoutPro,
  iniciarCheckoutPagbank,
  calcularTetoParcelas,
  validarCupom,
  resolverItensCarrinho,
  type CheckoutPixData,
  type CartaoInput,
  type CarrinhoResolvido,
} from "@/actions/checkout";
import PixPanel from "@/components/checkout/PixPanel";
import CardPaymentBrick from "@/components/checkout/CardPaymentBrick";
import ThreeDsChallenge from "@/components/checkout/ThreeDsChallenge";
import { carregarDeviceMp } from "@/lib/mp-device";
import { relatarFalhaCartao } from "@/lib/falha-cartao";
import { semanasDisponiveis } from "@/lib/semana-envio";

export type CheckoutPrefill = {
  nome: string;
  telefone: string;
  email: string;
  cpfCnpj: string;
  cep: string;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
};

// Só os campos visíveis do formulário (transportadora/itens vêm do carrinho e da
// regra de frete, não do form). Reusa as mensagens PT + o refine condicional do
// endereço (na retirada o endereço não é exigido; tipoEntrega fica no form).
const camposSchema = checkoutBaseSchema
  .omit({
    transportadora: true,
    modalidadeFrete: true,
    itens: true,
  })
  .superRefine(refineEntrega);
type CamposInput = z.input<typeof camposSchema>;
type CamposOutput = z.output<typeof camposSchema>;

// Ordem visual dos campos — para focar o PRIMEIRO com erro.
const FIELD_ORDER: (keyof CamposInput)[] = [
  "nome",
  "email",
  "telefone",
  "cpfCnpj",
  "cep",
  "logradouro",
  "numero",
  "bairro",
  "uf",
  "cidade",
];

type JadlogOpt = {
  id: number;
  name: string;
  price: number;
  deliveryTime: number;
  requerAvaliacao: boolean;
};
type FreteEndereco = {
  rua: string | null;
  bairro: string | null;
  cidade: string | null;
  uf: string | null;
};
type FreteResponse = {
  endereco: FreteEndereco | null;
  jadlog: JadlogOpt[];
  gollog: { min: number; max: number };
};
// Opção de frete de produto seco, como /api/frete/seco devolve. Declarada aqui
// (e não importada de lib/shipping) porque aquele módulo é server-only.
type OpcaoSeco = {
  servicoId: number;
  empresa: string;
  servico: string;
  label: string;
  preco: number;
  prazoDias: number;
};

function formatCep(raw: string) {
  const d = raw.replace(/\D/g, "").slice(0, 8);
  return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
}
function formatTel(raw: string) {
  const d = raw.replace(/\D/g, "").slice(0, 11);
  if (d.length <= 2) return d;
  if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10)
    return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}
function formatCpf(raw: string) {
  const d = raw.replace(/\D/g, "").slice(0, 14);
  if (d.length <= 11) {
    return d
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
  }
  return d
    .replace(/(\d{2})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1/$2")
    .replace(/(\d{4})(\d{1,2})$/, "$1-$2");
}

const inputBase =
  "w-full min-h-11 px-3 rounded-lg border bg-white text-sm text-primary placeholder:text-muted-foreground focus:outline-none focus:ring-1 transition-all";
const inputOk =
  "border-border focus:border-primary focus:ring-primary/30";
const inputErr =
  "border-red-500 focus:border-red-500 focus:ring-red-500/30";
const labelCls = "block text-xs font-medium text-primary mb-1";

function cls(hasError: unknown) {
  return `${inputBase} ${hasError ? inputErr : inputOk}`;
}

// Componente de mensagem de erro — no topo do módulo (regra static-components).
function FieldError({ msg }: { msg?: string }) {
  return msg ? (
    <p role="alert" className="mt-1 text-xs text-red-600">
      {msg}
    </p>
  ) : null;
}

// Foco + scroll suave num campo pelo id (= nome do campo no RHF).
function focarCampo(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  (el as HTMLElement).focus({ preventScroll: true });
}

export default function CheckoutClient({
  prefill,
  mpPublicKey,
  pagbank,
  freteGratis,
  retirada,
}: {
  prefill: CheckoutPrefill;
  mpPublicKey: string | null;
  pagbank: { ativo: boolean };
  freteGratis: { ativo: boolean; acimaDe: number | null };
  retirada: { ativo: boolean; instrucoes: string | null };
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Desafio 3DS em andamento (o banco pediu confirmação ao cliente).
  const [desafio3ds, setDesafio3ds] = useState<{
    paymentId: string;
    externalResourceUrl: string;
    creq: string;
  } | null>(null);

  // Fingerprint do antifraude do MP: começa a coletar já na abertura do
  // checkout, não só quando o cliente escolhe cartão. Quanto mais cedo carrega,
  // mais sinal o MP tem na hora de decidir — e menos cartão bom é recusado.
  useEffect(() => {
    carregarDeviceMp("checkout");
  }, []);

  const items = useCart((s) => s.items);
  const totalPeixes = useCart(selectTotalPeixes);
  const subtotalPixCart = useCart(selectSubtotalPix);
  const subtotalCheioCart = useCart(selectSubtotalCheio);
  const cupom = useCart((s) => s.cupom);
  const setCupom = useCart((s) => s.setCupom);
  const clearCupom = useCart((s) => s.clearCupom);

  const [codigoCupom, setCodigoCupom] = useState("");
  const [cupomErro, setCupomErro] = useState<string | null>(null);
  const [aplicandoCupom, startCupom] = useTransition();

  const router = useRouter();
  const {
    register,
    handleSubmit,
    setValue,
    getValues,
    watch,
    trigger,
    getFieldState,
    formState: { errors, isSubmitted },
  } = useForm<CamposInput, unknown, CamposOutput>({
    resolver: zodResolver(camposSchema),
    defaultValues: { ...prefill, tipoEntrega: "ENVIO" },
    shouldFocusError: false, // foco/scroll manual e suave (abaixo)
  });

  // Captura o LEAD (contato) no blur de e-mail/telefone — uma vez por contato.
  // Recuperação de carrinho abandonado: o contato é salvo já; o aviso de abandono
  // sai do cron se não virar pedido. Silencioso (best-effort).
  const leadRef = useRef("");
  function capturarLead() {
    const email = (getValues("email") ?? "").trim().toLowerCase();
    const telefone = (getValues("telefone") ?? "").replace(/\D/g, "");
    const emailOk = email.includes("@") && email.length > 4;
    const telOk = telefone.length >= 10;
    if (!emailOk && !telOk) return;
    // O carrinho entra na chave: mudou o carrinho, o abandono precisa do valor novo.
    const chave = `${email}|${telefone}|${itensKey}|${cupom ?? ""}`;
    if (chave === leadRef.current) return; // já capturado com esse contato e carrinho
    leadRef.current = chave;
    void registrarLeadCheckout({
      nome: (getValues("nome") ?? "").trim(),
      email,
      telefone,
      itens: itensPedido(),
      cupom,
    });
  }

  // Forma de pagamento (Pix padrão) + teto de parcelas (do servidor) + recusa.
  // Abas MP (pix/cartao/mp) + PagBank card-only (pb_cartao — 2º adquirente p/
  // recuperar cartão recusado pela antifraude do MP).
  const [aba, setAba] = useState<"pix" | "cartao" | "mp" | "pb_cartao">("pix");
  // Modalidade de frete escolhida (Jadlog terrestre padrão | Gollog aéreo).
  const [modalidade, setModalidade] = useState<"TERRESTRE" | "AEREO">(
    "TERRESTRE",
  );
  // Tipo de entrega: ENVIO (despacha) | RETIRADA (cliente busca, frete 0). Sincroniza
  // no RHF para o refine do schema dispensar o endereço na retirada.
  const [tipoEntrega, setTipoEntrega] = useState<"ENVIO" | "RETIRADA">("ENVIO");
  // Semana que o cliente prefere receber. "" = assim que estiver pronto.
  const [semanaEnvio, setSemanaEnvio] = useState("");
  // Calculado uma vez por render do componente: a lista não muda durante a compra.
  const semanas = useMemo(() => semanasDisponiveis(), []);
  const isRetirada = tipoEntrega === "RETIRADA";
  function escolherEntrega(tipo: "ENVIO" | "RETIRADA") {
    setTipoEntrega(tipo);
    setValue("tipoEntrega", tipo, { shouldValidate: isSubmitted });
  }
  const [teto, setTeto] = useState(1);
  const [recusa, setRecusa] = useState<string | null>(null);
  // Preço EFETIVO do servidor (campanha automática + código secreto). Fonte única
  // do carrinho e do checkout. Fallback no cart até carregar.
  const [resolvido, setResolvido] = useState<CarrinhoResolvido | null>(null);

  // Frete
  const [freteLoading, setFreteLoading] = useState(false);
  const [freteErro, setFreteErro] = useState<string | null>(null);
  const [frete, setFrete] = useState<FreteResponse | null>(null);
  // Carrinho 100% seco: em vez de terrestre/aéreo, o cliente escolhe entre a
  // transportadora mais barata e a mais rápida que o Melhor Envio devolveu.
  const [opcoesSeco, setOpcoesSeco] = useState<OpcaoSeco[] | null>(null);
  const [servicoSel, setServicoSel] = useState<number | null>(null);
  const [enderecoSeco, setEnderecoSeco] = useState<FreteEndereco | null>(null);

  // Submit / Pix
  const [pending, startTransition] = useTransition();
  const [erro, setErro] = useState<string | null>(null);
  const [pix, setPix] = useState<CheckoutPixData | null>(null);

  const cepDigits = (watch("cep") ?? "").replace(/\D/g, "");
  const cepValido = /^\d{8}$/.test(cepDigits);
  const maxPeixes = resolvido?.maxPeixesFreteAuto ?? 10;
  // Carrinho sem nenhuma carga viva: ração, criadeira, filtro. Não usa isopor
  // nem Jadlog obrigatória. O servidor reconfere pelo banco no fechamento.
  const soSeco = carrinhoSoSeco(items);
  // Na retirada a quantidade não importa (não há frete) — o limite de caixa some.
  // No carrinho seco também não: o limite é de peixes por caixa.
  const excedeCaixa = !isRetirada && !soSeco && totalPeixes > maxPeixes;

  // Terrestre = Jadlog .Com (id 4, via Melhor Envio). Aéreo = Gollog fixo por UF.
  const jadlogSel = useMemo(
    () => frete?.jadlog.find((j) => j.id === 4) ?? frete?.jadlog[0] ?? null,
    [frete],
  );
  const ufAtual = (watch("uf") ?? "").toUpperCase();
  const gollogInfo = freteGollog(ufAtual); // {preco, regiao} | null
  // Opção seca escolhida (padrão: a primeira, que é sempre a mais barata).
  const secoSel = useMemo(() => {
    if (!opcoesSeco || opcoesSeco.length === 0) return null;
    return opcoesSeco.find((o) => o.servicoId === servicoSel) ?? opcoesSeco[0];
  }, [opcoesSeco, servicoSel]);
  // Valor do frete conforme a modalidade escolhida. Na retirada é sempre 0.
  const freteValor = isRetirada
    ? 0
    : soSeco
      ? (secoSel?.preco ?? null)
      : modalidade === "AEREO"
        ? (gollogInfo?.preco ?? null)
        : (jadlogSel?.price ?? null);
  // Há opções a mostrar quando o frete foi calculado (Jadlog ou secas) — aí a UF
  // também já foi preenchida (autofill do ViaCEP), liberando o Gollog.
  const freteCalculado = frete != null || opcoesSeco != null;
  // Endereço do ViaCEP: vem da cotação de peixe ou da cotação seca.
  const enderecoCep = frete?.endereco ?? enderecoSeco;

  // Endereço (Seção 3): bloqueado até calcular o CEP. Quando o ViaCEP não devolve
  // a rua (CEP genérico/sem dados ou ViaCEP fora), desbloqueia vazio p/ manual.
  const enderecoBloqueado = !freteCalculado;
  const viacepSemResultado = freteCalculado && !enderecoCep?.rua;

  // Subtotais EFETIVOS (com campanha + código secreto). Base = "de/por". Cart é
  // fallback até o servidor responder.
  const subtotalPixEfetivo = resolvido?.subtotalPixEfetivo ?? subtotalPixCart;
  const subtotalCheioEfetivo =
    resolvido?.subtotalCheioEfetivo ?? subtotalCheioCart;
  // Mapa por item → preços efetivos + base (para o resumo mostrar de/por + selo).
  const precoMap = useMemo(() => {
    const m = new Map<
      string,
      { base: number; pix: number; cartao: number; campanha: boolean; codigo: string | null; pct: number }
    >();
    resolvido?.linhas.forEach((l) =>
      m.set(`${l.produtoId}|${l.composicao ?? ""}`, {
        base: l.precoCheioBase,
        pix: l.precoPixEfetivo,
        cartao: l.precoCheioEfetivo,
        campanha: l.tipoCupomVencedor === "CAMPANHA",
        codigo: l.cupomCodigo,
        pct: l.descontoPercent,
      }),
    );
    return m;
  }, [resolvido]);

  // Frete grátis: base = subtotal EFETIVO do cartão (com campanha), igual ao
  // servidor. Config vem do resolvido (fallback no prop). Não promete acima do
  // limite de peixes (frete combinado no WhatsApp).
  const fg = resolvido?.freteGratis ?? freteGratis;
  // Frete grátis não se aplica na retirada (o frete já é 0 e não há barra/progresso).
  const freteCampanha = resolvido?.freteGratisCampanha ?? null;
  // Carrinho só da campanha segue a regra dela (unidades), igual ao servidor.
  const freteGratisAplicado =
    !isRetirada &&
    !excedeCaixa &&
    (freteCampanha
      ? freteCampanha.ganhou
      : fg.ativo && subtotalCheioEfetivo >= (fg.acimaDe ?? Infinity));
  const freteEfetivo = isRetirada ? 0 : freteGratisAplicado ? 0 : freteValor;
  // Barra de progresso (só no envio, ativo e dentro do limite de peixes).
  const mostraBarraFreteGratis =
    !isRetirada && (fg.ativo || !!freteCampanha) && !excedeCaixa;
  const faltaFreteGratis = Math.max(0, (fg.acimaDe ?? 0) - subtotalCheioEfetivo);
  const faltamUnidadesFrete = freteCampanha
    ? Math.max(0, freteCampanha.minimo - freteCampanha.unidades)
    : 0;
  const freteGratisPct = freteGratisAplicado
    ? 100
    : freteCampanha
      ? Math.min(100, Math.round((freteCampanha.unidades / freteCampanha.minimo) * 100))
      : fg.acimaDe && fg.acimaDe > 0
        ? Math.min(100, Math.round((subtotalCheioEfetivo / fg.acimaDe) * 100))
        : 0;

  // Totais por aba a partir dos subtotais EFETIVOS (já com campanha/cupom). O
  // cartão (Brick) usa totalCartao — bate com o que o servidor cobra.
  // Economia REAL do Pix = cartão efetivo − Pix efetivo (com campanha). No preço
  // único (Pix = cartão) dá 0 → a linha "Você economiza no Pix" não aparece.
  const economiaPix = Math.max(0, subtotalCheioEfetivo - subtotalPixEfetivo);
  // Só o Pix (MP) usa o subtotal com desconto Pix; cartão usa o cheio.
  const abaUsaPix = aba === "pix";
  const subtotalEfetivoAba = abaUsaPix
    ? subtotalPixEfetivo
    : subtotalCheioEfetivo;
  const total = Math.max(0, subtotalEfetivoAba + (freteEfetivo ?? 0));
  const totalCartao = Math.max(0, subtotalCheioEfetivo + (freteEfetivo ?? 0));

  // Frete obrigatório: depois de uma tentativa de envio, sem valor e ≤10 peixes.
  const freteFaltando = isSubmitted && !excedeCaixa && freteValor == null;
  const temErros = Object.keys(errors).length > 0 || freteFaltando;

  // ── Analytics (GA4) — sem dado pessoal, só ids/valores ──
  // Itens do carrinho no formato do GA4 (preço Pix = preço efetivo destacado).
  function gaItens(): AnalyticsItem[] {
    return items.map((i) => ({
      item_id: i.produtoId,
      item_name: i.nome,
      price: i.precoPix,
      quantity: i.quantidade,
    }));
  }
  // begin_checkout uma vez, quando o carrinho hidratar com itens.
  const beginFired = useRef(false);
  useEffect(() => {
    if (beginFired.current || items.length === 0) return;
    beginFired.current = true;
    trackBeginCheckout(
      items.map((i) => ({
        item_id: i.produtoId,
        item_name: i.nome,
        price: i.precoPix,
        quantity: i.quantidade,
      })),
      subtotalPixCart,
    );
  }, [items, subtotalPixCart]);

  async function calcularFrete() {
    if (!cepValido || freteLoading) return;
    setFreteLoading(true);
    setFreteErro(null);
    // Autofill do endereço a partir do ViaCEP (preenche o que estiver vazio).
    const autofill = (e: FreteEndereco | null) => {
      if (!e) return;
      const fill = (
        campo: "logradouro" | "bairro" | "cidade" | "uf",
        valor: string | null,
      ) => {
        if (!getValues(campo) && valor) {
          setValue(campo, valor, { shouldValidate: isSubmitted });
        }
      };
      fill("logradouro", e.rua);
      fill("bairro", e.bairro);
      fill("cidade", e.cidade);
      fill("uf", e.uf);
    };
    try {
      // Carrinho seco cota o catálogo inteiro do ME; carrinho com peixe segue
      // na rota antiga (caixa de isopor, Jadlog .Com).
      const res = soSeco
        ? await fetch("/api/frete/seco", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              cepDestino: cepDigits,
              itens: items.map((i) => ({
                produtoId: i.produtoId,
                quantidade: i.quantidade,
              })),
            }),
          })
        : await fetch("/api/frete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cepDestino: cepDigits, qtd: totalPeixes }),
          });
      const data = await res.json();
      if (!res.ok) {
        setFrete(null);
        setOpcoesSeco(null);
        setFreteErro(data?.error ?? "Não foi possível calcular o frete.");
      } else if (soSeco) {
        const d = data as { endereco: FreteEndereco | null; opcoes: OpcaoSeco[] };
        setOpcoesSeco(d.opcoes);
        setServicoSel(d.opcoes[0]?.servicoId ?? null);
        setEnderecoSeco(d.endereco);
        autofill(d.endereco);
      } else {
        setFrete(data as FreteResponse);
        autofill((data as FreteResponse).endereco);
      }
    } catch {
      setFrete(null);
      setOpcoesSeco(null);
      setFreteErro("Falha de rede ao calcular o frete.");
    } finally {
      setFreteLoading(false);
    }
  }

  // Teto de parcelas (servidor) p/ o Brick — min(12, menor parcelasMax do carrinho).
  const produtoIdsKey = items.map((i) => i.produtoId).join(",");
  useEffect(() => {
    if (items.length === 0) return;
    let ativo = true;
    calcularTetoParcelas(items.map((i) => i.produtoId)).then((t) => {
      if (ativo) setTeto(t);
    });
    return () => {
      ativo = false;
    };
    // produtoIdsKey resume os ids do carrinho (evita refazer a cada render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [produtoIdsKey]);

  // Itens do carrinho no formato da action (reuso Pix/Cartão).
  const itensPedido = () =>
    items.map((i) => ({
      produtoId: i.produtoId,
      composicao: i.composicao,
      quantidade: i.quantidade,
    }));

  function aplicarCupom() {
    const codigo = codigoCupom.trim();
    if (!codigo) {
      setCupomErro("Informe um código.");
      return;
    }
    startCupom(async () => {
      const r = await validarCupom(codigo, itensPedido());
      if (r.ok) {
        setCupom(r.codigo); // o desconto entra via resolverItensCarrinho
        setCupomErro(null);
        setCodigoCupom("");
      } else {
        setCupomErro(r.motivo);
      }
    });
  }

  function removerCupom() {
    clearCupom();
    setCupomErro(null);
  }

  // Preços autoritativos (cheio + Pix) do servidor — refaz quando o carrinho muda.
  const itensKey = items
    .map((i) => `${i.produtoId}|${i.composicao ?? ""}|${i.quantidade}`)
    .join(";");
  useEffect(() => {
    if (items.length === 0) return;
    let ativo = true;
    resolverItensCarrinho(itensPedido(), cupom).then((r) => {
      if (ativo) setResolvido(r);
    });
    return () => {
      ativo = false;
    };
    // itensKey resume ids+composição+qtd; cupom = código secreto aplicado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itensKey, cupom]);

  // Contato já salvo e o carrinho mudou: atualiza o abandono com o carrinho novo.
  useEffect(() => {
    if (!leadRef.current || items.length === 0) return;
    capturarLead();
    // capturarLead lê o formulário na hora; só o carrinho dispara aqui.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itensKey, cupom]);

  // Código secreto salvo deixou de valer (expirou/esgotou/não cobre) → remove.
  useEffect(() => {
    if (!cupom || items.length === 0) return;
    let ativo = true;
    validarCupom(cupom, itensPedido()).then((r) => {
      if (ativo && !r.ok) clearCupom();
    });
    return () => {
      ativo = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itensKey, cupom]);

  function onValid(data: CamposOutput) {
    // O submit do form é só do Pix (MP); as demais abas têm botão próprio.
    if (aba !== "pix") return;
    // Frete entra como “erro” do mesmo jeito: sem ele, não submete (só no envio —
    // a retirada não tem frete nem limite de caixa).
    if (!isRetirada) {
      if (excedeCaixa) {
        focarCampo("cep");
        return;
      }
      if (freteValor == null) {
        focarCampo("cep");
        return;
      }
    }
    trackAddPaymentInfo(gaItens(), total, "pix");
    setErro(null);
    startTransition(async () => {
      const res = await criarPedidoCheckout({
        ...data,
        complemento: data.complemento ?? "",
        tipoEntrega,
        transportadora: soSeco
          ? "OUTRO"
          : modalidade === "AEREO"
            ? "GOLLOG"
            : "JADLOG",
        modalidadeFrete: soSeco ? "SECO" : modalidade,
        servicoEnvioId: soSeco ? (secoSel?.servicoId ?? undefined) : undefined,
        semanaEnvio,
        cupomCodigo: cupom ?? "",
        itens: itensPedido(),
      });
      if (res.ok) {
        setPix(res.data);
      } else {
        setErro(res.error);
      }
    });
  }

  // Form inválido: foca + rola suave pro primeiro campo com erro.
  const onInvalid: SubmitErrorHandler<CamposInput> = (formErrors) => {
    const primeiro = FIELD_ORDER.find((f) => formErrors[f]);
    if (primeiro) focarCampo(primeiro);
  };

  const submeter = handleSubmit(onValid, onInvalid);

  // Pagamento com cartão: o Brick chama isto no onSubmit. Valida o checkout
  // (mesma UX do Pix) ANTES de cobrar; depois trata os três desfechos. Lança em
  // erro/recusa pra o Brick reabilitar o botão e deixar tentar de novo.
  async function onCartao(cartao: CartaoInput) {
    setErro(null);
    setRecusa(null);

    // Barrado aqui o cartão nem chega ao gateway. Registra QUAIS campos (só o
    // nome, nunca o valor): campo que trava todo mundo é defeito nosso.
    const barrar = (motivo: string) =>
      relatarFalhaCartao({
        etapa: "VALIDACAO",
        mensagem: motivo,
        valor: totalCartao,
        parcelas: cartao.installments,
        email: getValues("email"),
        telefone: getValues("telefone"),
      });

    const valido = await trigger();
    if (!valido) {
      const invalidos = FIELD_ORDER.filter((f) => getFieldState(f).invalid);
      if (invalidos[0]) focarCampo(invalidos[0]);
      barrar(`checkout com campo inválido: ${invalidos.join(", ") || "?"}`);
      throw new Error("Revise os campos destacados.");
    }
    if (!isRetirada && (excedeCaixa || freteValor == null)) {
      focarCampo("cep");
      barrar(excedeCaixa ? "acima do limite de peixes por caixa" : "frete não calculado");
      throw new Error("Calcule o frete pelo seu CEP para continuar.");
    }

    trackAddPaymentInfo(gaItens(), totalCartao, "cartao");

    const dados = getValues();
    // A própria chamada pode morrer (rede, deploy no meio da sessão). Sem este
    // catch a tentativa sumia: nada no gateway, nada no banco, nada no log.
    let res;
    try {
      res = await pagarComCartao(
      {
        ...dados,
        complemento: dados.complemento ?? "",
        tipoEntrega,
        transportadora: soSeco
          ? "OUTRO"
          : modalidade === "AEREO"
            ? "GOLLOG"
            : "JADLOG",
        modalidadeFrete: soSeco ? "SECO" : modalidade,
        servicoEnvioId: soSeco ? (secoSel?.servicoId ?? undefined) : undefined,
        semanaEnvio,
        cupomCodigo: cupom ?? "",
        itens: itensPedido(),
      },
      cartao,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      relatarFalhaCartao({
        etapa: "COBRANCA",
        mensagem: `chamada do checkout falhou: ${msg}`,
        valor: totalCartao,
        email: dados.email,
        telefone: dados.telefone,
      });
      setErro(
        "A conexão caiu antes de concluir o pagamento. Tente de novo ou pague no Pix (com desconto).",
      );
      throw e;
    }

    if (res.resultado === "aprovado") {
      router.push(`/pedido/${res.numero.replace(/^#/, "")}/sucesso${res.token ? `?t=${res.token}` : ""}`);
      return;
    }
    if (res.resultado === "analise") {
      router.push(`/pedido/${res.numero.replace(/^#/, "")}/analise${res.token ? `?t=${res.token}` : ""}`);
      return;
    }
    if (res.resultado === "desafio") {
      // Banco quer autenticar. Abre o desafio; quem fecha o pedido é o retorno
      // dele (ou o webhook, se o cliente abandonar).
      setDesafio3ds({
        paymentId: res.paymentId,
        externalResourceUrl: res.externalResourceUrl,
        creq: res.creq,
      });
      return;
    }
    if (res.resultado === "recusado") {
      setRecusa(res.mensagem);
      throw new Error(res.mensagem);
    }
    setErro(res.mensagem);
    throw new Error(res.mensagem);
  }

  // Fim do desafio 3DS: o navegador só avisa que a tela fechou — o desfecho vem
  // da consulta ao MP feita no servidor.
  async function onFim3ds(paymentId: string) {
    const res = await finalizarDesafio3ds(paymentId);
    setDesafio3ds(null);
    if (res.resultado === "aprovado") {
      router.push(`/pedido/${res.numero.replace(/^#/, "")}/sucesso${res.token ? `?t=${res.token}` : ""}`);
      return;
    }
    if (res.resultado === "analise") {
      router.push(`/pedido/${res.numero.replace(/^#/, "")}/analise${res.token ? `?t=${res.token}` : ""}`);
      return;
    }
    if (res.resultado === "recusado") {
      setRecusa(res.mensagem);
      return;
    }
    // "desafio" não volta daqui (a consulta já é o desfecho); trata como erro.
    setErro(
      res.resultado === "erro"
        ? res.mensagem
        : "Não conseguimos confirmar o pagamento. Tente de novo.",
    );
  }

  // Checkout Pro (Wallet): valida igual ao Pix, cria a preference e redireciona
  // ao ambiente do MP. A confirmação vem do webhook (volta pela /analise).
  function onMercadoPago() {
    setErro(null);
    setRecusa(null);
    startTransition(async () => {
      const valido = await trigger();
      if (!valido) {
        const primeiro = FIELD_ORDER.find((f) => getFieldState(f).invalid);
        if (primeiro) focarCampo(primeiro);
        return;
      }
      if (!isRetirada && (excedeCaixa || freteValor == null)) {
        focarCampo("cep");
        return;
      }
      trackAddPaymentInfo(gaItens(), totalCartao, "mercadopago");
      const dados = getValues();
      const res = await iniciarCheckoutPro({
        ...dados,
        complemento: dados.complemento ?? "",
        tipoEntrega,
        transportadora: soSeco
          ? "OUTRO"
          : modalidade === "AEREO"
            ? "GOLLOG"
            : "JADLOG",
        modalidadeFrete: soSeco ? "SECO" : modalidade,
        servicoEnvioId: soSeco ? (secoSel?.servicoId ?? undefined) : undefined,
        semanaEnvio,
        cupomCodigo: cupom ?? "",
        itens: itensPedido(),
      });
      if (res.ok) {
        window.location.href = res.initPoint; // sai do site pro ambiente do MP
      } else {
        setErro(res.error);
      }
    });
  }

  // ── PagBank (checkout hospedado, card-only) ──────────────────────────────────
  // Valida igual ao Pix/MP, cria o checkout no PagBank e redireciona o cliente à
  // página do PagBank (onde ele digita o cartão). A confirmação vem do webhook
  // (volta pra /analise, que faz o poll do status no banco).
  function onCartaoPagbank() {
    setErro(null);
    setRecusa(null);
    startTransition(async () => {
      const valido = await trigger();
      if (!valido) {
        const primeiro = FIELD_ORDER.find((f) => getFieldState(f).invalid);
        if (primeiro) focarCampo(primeiro);
        return;
      }
      if (!isRetirada && (excedeCaixa || freteValor == null)) {
        focarCampo("cep");
        return;
      }
      trackAddPaymentInfo(gaItens(), totalCartao, "cartao");
      const dados = getValues();
      const res = await iniciarCheckoutPagbank({
        ...dados,
        complemento: dados.complemento ?? "",
        tipoEntrega,
        transportadora: soSeco
          ? "OUTRO"
          : modalidade === "AEREO"
            ? "GOLLOG"
            : "JADLOG",
        modalidadeFrete: soSeco ? "SECO" : modalidade,
        servicoEnvioId: soSeco ? (secoSel?.servicoId ?? undefined) : undefined,
        semanaEnvio,
        cupomCodigo: cupom ?? "",
        itens: itensPedido(),
      });
      if (res.ok) {
        window.location.href = res.initPoint; // sai do site pro ambiente do PagBank
      } else {
        setErro(res.error);
      }
    });
  }

  // ── Hidratação / carrinho vazio ──
  if (!mounted) {
    return (
      <div className="container-site py-20">
        <p className="text-muted-foreground">Carregando…</p>
      </div>
    );
  }

  if (!pix && items.length === 0) {
    return (
      <div className="container-site py-20 flex flex-col items-center text-center gap-4">
        <div className="w-16 h-16 rounded-full bg-muted flex items-center justify-center">
          <ShoppingCart className="w-7 h-7 text-muted-foreground" aria-hidden="true" />
        </div>
        <h1 className="text-primary text-2xl font-semibold">
          Seu carrinho está vazio
        </h1>
        <Link
          href="/"
          className="bg-secondary text-white text-sm font-semibold px-6 py-2.5 rounded-pill hover:brightness-110 transition-all"
        >
          Ver produtos
        </Link>
      </div>
    );
  }

  // ── Pix gerado: tela do QR + copia-e-cola + contagem + poll de status ──
  if (pix) {
    return <PixPanel pix={pix} />;
  }

  // ── Formulário de checkout ──
  return (
    <div className="container-site py-12">
      {desafio3ds && (
        <ThreeDsChallenge
          externalResourceUrl={desafio3ds.externalResourceUrl}
          creq={desafio3ds.creq}
          onConcluido={() => onFim3ds(desafio3ds.paymentId)}
        />
      )}

      <h1 className="text-primary text-2xl font-semibold mb-6">
        Finalizar pedido
      </h1>

      <form
        noValidate
        onSubmit={submeter}
        className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start"
      >
        {/* Coluna principal: dados + entrega + frete */}
        <div className="lg:col-span-2 space-y-6">
          {/* Identificação */}
          <section className="bg-white border border-border rounded-xl p-5 space-y-4">
            <h2 className="text-primary font-semibold">Seus dados</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className={labelCls} htmlFor="nome">
                  Nome completo
                </label>
                <input
                  id="nome"
                  className={cls(errors.nome)}
                  autoComplete="name"
                  aria-invalid={!!errors.nome}
                  {...register("nome")}
                />
                <FieldError msg={errors.nome?.message} />
              </div>
              <div>
                <label className={labelCls} htmlFor="email">
                  E-mail
                </label>
                <input
                  id="email"
                  type="email"
                  className={cls(errors.email)}
                  autoComplete="email"
                  aria-invalid={!!errors.email}
                  {...register("email", { onBlur: capturarLead })}
                />
                <FieldError msg={errors.email?.message} />
              </div>
              <div>
                <label className={labelCls} htmlFor="telefone">
                  Telefone / WhatsApp
                </label>
                <input
                  id="telefone"
                  inputMode="numeric"
                  className={cls(errors.telefone)}
                  autoComplete="tel"
                  aria-invalid={!!errors.telefone}
                  {...register("telefone", { onBlur: capturarLead })}
                  onChange={(e) =>
                    setValue("telefone", formatTel(e.target.value), {
                      shouldValidate: isSubmitted,
                    })
                  }
                />
                <FieldError msg={errors.telefone?.message} />
              </div>
              <div>
                <label className={labelCls} htmlFor="cpfCnpj">
                  CPF / CNPJ
                </label>
                <input
                  id="cpfCnpj"
                  inputMode="numeric"
                  className={cls(errors.cpfCnpj)}
                  aria-invalid={!!errors.cpfCnpj}
                  {...register("cpfCnpj")}
                  onChange={(e) =>
                    setValue("cpfCnpj", formatCpf(e.target.value), {
                      shouldValidate: isSubmitted,
                    })
                  }
                />
                <FieldError msg={errors.cpfCnpj?.message} />
              </div>
            </div>
          </section>

          {/* ── Seção 2 — Entrega (escolha + CEP/frete ou retirada) ── */}
          <section className="bg-white border border-border rounded-xl p-5 space-y-4">
            <h2 className="text-primary font-semibold">Entrega</h2>

            {/* Escolha do tipo de entrega — só quando a retirada está ligada */}
            {retirada.ativo && (
              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-primary mb-1">
                  Como você quer receber?
                </legend>
                <label
                  className={`flex items-center gap-3 rounded-lg border p-3 text-sm cursor-pointer transition-all ${
                    !isRetirada
                      ? "border-primary/60 bg-primary/5"
                      : "border-border hover:border-primary/40"
                  }`}
                >
                  <input
                    type="radio"
                    name="tipoEntrega"
                    className="accent-secondary"
                    checked={!isRetirada}
                    onChange={() => escolherEntrega("ENVIO")}
                  />
                  <span className="flex-1">
                    <span className="flex items-center gap-1.5 text-primary font-medium">
                      <Truck size={14} aria-hidden="true" />
                      Receber em casa
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      calcule o frete pelo seu CEP
                    </span>
                  </span>
                </label>

                <label
                  className={`flex items-center gap-3 rounded-lg border p-3 text-sm cursor-pointer transition-all ${
                    isRetirada
                      ? "border-primary/60 bg-primary/5"
                      : "border-border hover:border-primary/40"
                  }`}
                >
                  <input
                    type="radio"
                    name="tipoEntrega"
                    className="accent-secondary"
                    checked={isRetirada}
                    onChange={() => escolherEntrega("RETIRADA")}
                  />
                  <span className="flex-1">
                    <span className="flex items-center gap-1.5 text-primary font-medium">
                      <MapPin size={14} aria-hidden="true" />
                      Vou retirar pessoalmente — Guarapari/ES
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      retirada presencial, sem frete
                    </span>
                  </span>
                  <span className="font-bold shrink-0 text-green-600">Grátis</span>
                </label>
              </fieldset>
            )}

            {/* Instruções de retirada + WhatsApp */}
            {isRetirada && (
              <div className="rounded-lg bg-bg-alt p-3 space-y-2 text-sm">
                <p className="flex items-start gap-2 text-primary">
                  <MapPin
                    size={15}
                    className="shrink-0 mt-0.5 text-secondary"
                    aria-hidden="true"
                  />
                  <span className="whitespace-pre-wrap">
                    {retirada.instrucoes?.trim() || RETIRADA_INSTRUCOES_PADRAO}
                  </span>
                </p>
                <a
                  href={whatsappLink(
                    "Olá! Quero retirar meu pedido pessoalmente em Guarapari/ES. Podemos combinar o horário?",
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 font-semibold text-green-700 underline hover:text-green-800"
                >
                  <WhatsAppIcon className="w-3.5 h-3.5 text-[#25D366]" />
                  Combinar o horário pelo WhatsApp
                </a>
              </div>
            )}

            {/* Envio (CEP + opções de frete) — só quando NÃO é retirada */}
            {!isRetirada && (
            <>
            {freteGratisAplicado && (
              <p className="flex items-center gap-2 text-sm font-medium text-green-700 bg-green-50 border border-green-200 rounded-lg p-3">
                <Truck size={16} className="shrink-0" aria-hidden="true" />
                Frete grátis neste pedido! Calcule o CEP para confirmarmos a
                entrega. O valor fica zerado.
              </p>
            )}

            {/* CEP + Calcular */}
            <div className="max-w-xs">
              <label className={labelCls} htmlFor="cep">
                CEP
              </label>
              <div className="flex gap-2">
                <input
                  id="cep"
                  inputMode="numeric"
                  className={cls(errors.cep || freteFaltando)}
                  autoComplete="postal-code"
                  maxLength={9}
                  aria-invalid={!!errors.cep}
                  {...register("cep")}
                  onChange={(e) => {
                    setValue("cep", formatCep(e.target.value), {
                      shouldValidate: isSubmitted,
                    });
                    setFrete(null); // muda CEP → bloqueia endereço de novo
                  }}
                />
                <button
                  type="button"
                  onClick={calcularFrete}
                  disabled={!cepValido || freteLoading}
                  className="inline-flex items-center justify-center min-h-11 px-4 rounded-lg border border-border text-primary font-medium text-sm hover:border-primary disabled:opacity-50 transition-all whitespace-nowrap"
                >
                  {freteLoading ? (
                    <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                  ) : (
                    "Calcular"
                  )}
                </button>
              </div>
              <FieldError msg={errors.cep?.message} />
            </div>

            {/* Estado / opções de frete */}
            <div aria-live="polite" className="space-y-2 empty:hidden">
              {freteErro && (
                <p role="alert" className="text-xs text-red-700">
                  {freteErro}
                </p>
              )}
              {freteFaltando && !freteErro && (
                <p role="alert" className="text-xs text-red-600">
                  Calcule o frete pelo seu CEP para continuar.
                </p>
              )}

              {/* Estado inicial — sem CEP calculado */}
              {!freteCalculado && !freteErro && !excedeCaixa && (
                <p className="text-sm text-muted-foreground">
                  Informe o CEP para ver as opções de envio.
                </p>
              )}

              {excedeCaixa && (
                <div className="text-xs text-amber-800 bg-amber-50 rounded-lg p-3 leading-snug space-y-1">
                  <p className="font-medium">
                    Mais de {maxPeixes} peixes neste pedido.
                  </p>
                  <p>
                    O frete acima desse limite é calculado manualmente. Finalize
                    no WhatsApp para combinarmos o envio.
                  </p>
                  <a
                    href={whatsappLink(
                      `Olá! Tenho um pedido com ${totalPeixes} peixes e gostaria de combinar o frete.`,
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 font-semibold underline hover:text-amber-900"
                  >
                    <WhatsAppIcon className="w-3.5 h-3.5 text-[#25D366]" />
                    Fechar no WhatsApp
                  </a>
                </div>
              )}

              {/* Carrinho seco: transportadoras reais do Melhor Envio. Sem
                  isopor, sem Jadlog obrigatória — é o que barateia o envio. */}
              {soSeco && opcoesSeco != null && (
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-primary mb-1">
                    Escolha o frete
                  </legend>
                  {opcoesSeco.map((o, i) => (
                    <label
                      key={o.servicoId}
                      className={`flex items-center gap-3 rounded-lg border p-3 text-sm cursor-pointer transition-all ${
                        secoSel?.servicoId === o.servicoId
                          ? "border-primary/60 bg-primary/5"
                          : "border-border hover:border-primary/40"
                      }`}
                    >
                      <input
                        type="radio"
                        name="servicoEnvio"
                        className="accent-secondary"
                        checked={secoSel?.servicoId === o.servicoId}
                        onChange={() => setServicoSel(o.servicoId)}
                      />
                      <span className="flex-1">
                        <span className="flex items-center gap-1.5 text-primary font-medium">
                          <Clock size={14} aria-hidden="true" />
                          {o.label}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {o.prazoDias} dias úteis
                          {opcoesSeco.length > 1
                            ? i === 0
                              ? " · mais barato"
                              : " · mais rápido"
                            : ""}
                        </span>
                      </span>
                      <span
                        className={`font-bold shrink-0 ${
                          freteGratisAplicado ? "text-green-600" : "text-primary"
                        }`}
                      >
                        {freteGratisAplicado ? "Grátis" : formatBRL(o.preco)}
                      </span>
                    </label>
                  ))}

                  {enderecoCep?.cidade && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <MapPin size={12} aria-hidden="true" />
                      {enderecoCep.cidade}
                      {enderecoCep.uf ? ` - ${enderecoCep.uf}` : ""}
                    </p>
                  )}
                </fieldset>
              )}

              {!soSeco && !excedeCaixa && (freteCalculado || !!gollogInfo) && (
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-primary mb-1">
                    Escolha o frete
                  </legend>

                  {/* Terrestre — Jadlog (via Melhor Envio) */}
                  <label
                    className={`flex items-center gap-3 rounded-lg border p-3 text-sm cursor-pointer transition-all ${
                      modalidade === "TERRESTRE"
                        ? "border-primary/60 bg-primary/5"
                        : "border-border hover:border-primary/40"
                    } ${jadlogSel ? "" : "opacity-60"}`}
                  >
                    <input
                      type="radio"
                      name="modalidadeFrete"
                      className="accent-secondary"
                      checked={modalidade === "TERRESTRE"}
                      disabled={!jadlogSel}
                      onChange={() => setModalidade("TERRESTRE")}
                    />
                    <span className="flex-1">
                      <span className="flex items-center gap-1.5 text-primary font-medium">
                        <Clock size={14} aria-hidden="true" />
                        JADLOG (terrestre)
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {jadlogSel
                          ? `entrega no seu CEP · ${jadlogSel.deliveryTime} dias úteis`
                          : "indisponível para esse CEP"}
                      </span>
                    </span>
                    <span
                      className={`font-bold shrink-0 ${
                        freteGratisAplicado && jadlogSel
                          ? "text-green-600"
                          : "text-primary"
                      }`}
                    >
                      {jadlogSel
                        ? freteGratisAplicado
                          ? "Grátis"
                          : formatBRL(jadlogSel.price)
                        : "-"}
                    </span>
                  </label>

                  {/* Aviso de prazo longo (>13 dias) — não bloqueia a escolha */}
                  {jadlogSel?.requerAvaliacao && (
                    <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5 leading-snug space-y-1">
                      <p className="flex items-start gap-1.5">
                        <AlertTriangle
                          size={13}
                          className="shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                        Prazo longo ({jadlogSel.deliveryTime} dias) é arriscado para
                        peixe vivo. Recomendamos combinar pelo WhatsApp ou usar o
                        aéreo.
                      </p>
                      <a
                        href={whatsappLink(
                          `Olá! O frete terrestre do meu CEP ficou em ${jadlogSel.deliveryTime} dias. Pode me ajudar com o envio?`,
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 font-semibold underline hover:text-amber-900"
                      >
                        <WhatsAppIcon className="w-3.5 h-3.5 text-[#25D366]" />
                        Combinar pelo WhatsApp
                      </a>
                    </div>
                  )}

                  {/* Aéreo — Gollog (tabela fixa por região) */}
                  <label
                    className={`flex items-center gap-3 rounded-lg border p-3 text-sm cursor-pointer transition-all ${
                      modalidade === "AEREO"
                        ? "border-primary/60 bg-primary/5"
                        : "border-border hover:border-primary/40"
                    } ${gollogInfo ? "" : "opacity-60"}`}
                  >
                    <input
                      type="radio"
                      name="modalidadeFrete"
                      className="accent-secondary"
                      checked={modalidade === "AEREO"}
                      disabled={!gollogInfo}
                      onChange={() => setModalidade("AEREO")}
                    />
                    <span className="flex-1">
                      <span className="flex items-center gap-1.5 text-primary font-medium">
                        <Plane size={14} aria-hidden="true" />
                        Gollog (aéreo)
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {gollogInfo ? "1–2 dias úteis" : "informe a UF do endereço"}
                      </span>
                    </span>
                    <span
                      className={`font-bold shrink-0 ${
                        freteGratisAplicado && gollogInfo
                          ? "text-green-600"
                          : "text-primary"
                      }`}
                    >
                      {gollogInfo
                        ? freteGratisAplicado
                          ? "Grátis"
                          : formatBRL(gollogInfo.preco)
                        : "-"}
                    </span>
                  </label>

                  {/* Aviso Gollog — retirada na base do aeroporto */}
                  {gollogInfo && (
                    <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5 leading-snug">
                      <strong>Retirada na base Gollog do aeroporto</strong> (não é
                      entregue em casa). Confirme que há uma unidade Gollog perto de
                      você antes de escolher.
                    </p>
                  )}

                  {enderecoCep?.cidade && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <MapPin size={12} aria-hidden="true" />
                      {enderecoCep.cidade}
                      {enderecoCep.uf ? ` - ${enderecoCep.uf}` : ""}
                    </p>
                  )}

                </fieldset>
              )}
            </div>
            </>
            )}

            {/* Semana preferida fica FORA do bloco de cotação: se o frete falhar
                ou o cliente ainda não tiver calculado, a escolha continua à
                mostra. É um pedido, não uma data fechada — o texto diz isso. */}
            <div className="border-t border-border pt-4">
              <label
                htmlFor="semanaEnvio"
                className="block text-xs font-medium text-primary mb-1"
              >
                Prefere receber em alguma semana?
              </label>
              <select
                id="semanaEnvio"
                value={semanaEnvio}
                onChange={(e) => setSemanaEnvio(e.target.value)}
                className="w-full h-11 px-3 rounded-lg border border-border text-sm bg-white focus:outline-none focus:border-secondary focus:ring-1 focus:ring-secondary"
              >
                <option value="">Assim que estiver pronto</option>
                {semanas.map((s) => (
                  <option key={s.chave} value={s.chave}>
                    Semana de {s.rotulo}
                  </option>
                ))}
              </select>
              {/* Sem peixe no pedido, a justificativa do "peixe vivo só viaja
                  quando o tempo ajuda" não explica nada ao cliente. */}
              <p className="text-[11px] text-muted-foreground mt-1.5 leading-snug">
                {soSeco
                  ? "A gente tenta encaixar na semana que você escolher. É um pedido, não uma data fechada."
                  : "A gente tenta encaixar na semana que você escolher. Peixe vivo só viaja quando está pronto e o tempo ajuda, então isso é um pedido, não uma data fechada."}
              </p>
            </div>
          </section>

          {/* ── Seção 3 — Endereço de entrega (envio; some na retirada) ── */}
          {!isRetirada && (
          <section className="bg-white border border-border rounded-xl p-5 space-y-4">
            <h2 className="text-primary font-semibold">Endereço de entrega</h2>

            {enderecoBloqueado ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground bg-bg-alt rounded-lg p-3">
                <MapPin size={15} className="shrink-0" aria-hidden="true" />
                Informe o CEP na seção{" "}
                <strong className="text-primary">Frete</strong> primeiro.
              </p>
            ) : viacepSemResultado ? (
              <p className="text-xs text-amber-800 bg-amber-50 rounded-lg p-2.5">
                Não encontramos o endereço automaticamente. Preencha à mão.
              </p>
            ) : null}

            <fieldset
              disabled={enderecoBloqueado}
              aria-disabled={enderecoBloqueado}
              className={
                enderecoBloqueado ? "opacity-50 pointer-events-none" : ""
              }
            >
              <div className="grid grid-cols-1 sm:grid-cols-6 gap-4">
                <div className="sm:col-span-4">
                  <label className={labelCls} htmlFor="logradouro">
                    Endereço
                  </label>
                  <input
                    id="logradouro"
                    className={cls(errors.logradouro)}
                    autoComplete="address-line1"
                    aria-invalid={!!errors.logradouro}
                    {...register("logradouro")}
                  />
                  <FieldError msg={errors.logradouro?.message} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelCls} htmlFor="numero">
                    Número
                  </label>
                  <input
                    id="numero"
                    className={cls(errors.numero)}
                    aria-invalid={!!errors.numero}
                    {...register("numero")}
                  />
                  <FieldError msg={errors.numero?.message} />
                </div>
                <div className="sm:col-span-3">
                  <label className={labelCls} htmlFor="bairro">
                    Bairro
                  </label>
                  <input
                    id="bairro"
                    className={cls(errors.bairro)}
                    aria-invalid={!!errors.bairro}
                    {...register("bairro")}
                  />
                  <FieldError msg={errors.bairro?.message} />
                </div>
                <div className="sm:col-span-3">
                  <label className={labelCls} htmlFor="complemento">
                    Complemento
                  </label>
                  <input
                    id="complemento"
                    className={cls(errors.complemento)}
                    placeholder="opcional"
                    {...register("complemento")}
                  />
                </div>
                <div className="sm:col-span-4">
                  <label className={labelCls} htmlFor="cidade">
                    Cidade
                  </label>
                  <input
                    id="cidade"
                    className={cls(errors.cidade)}
                    aria-invalid={!!errors.cidade}
                    {...register("cidade")}
                  />
                  <FieldError msg={errors.cidade?.message} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelCls} htmlFor="uf">
                    UF
                  </label>
                  <input
                    id="uf"
                    className={cls(errors.uf)}
                    maxLength={2}
                    aria-invalid={!!errors.uf}
                    {...register("uf")}
                    onChange={(e) =>
                      setValue("uf", e.target.value.toUpperCase().slice(0, 2), {
                        shouldValidate: isSubmitted,
                      })
                    }
                  />
                  <FieldError msg={errors.uf?.message} />
                </div>
              </div>
            </fieldset>
          </section>
          )}
        </div>

        {/* Resumo */}
        <div className="bg-white border border-border rounded-xl p-5 space-y-4 lg:sticky lg:top-4">
          <h2 className="text-primary font-semibold">Resumo</h2>

          {temErros && (
            <p
              role="alert"
              className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2 flex items-center gap-1.5"
            >
              <AlertTriangle size={13} aria-hidden="true" />
              Revise os campos destacados.
            </p>
          )}

          <ul className="divide-y divide-border text-sm">
            {items.map((i) => {
              const srv = precoMap.get(`${i.produtoId}|${i.composicao ?? ""}`);
              // Preço efetivo do servidor (campanha/cupom) conforme a aba.
              const unit = srv
                ? abaUsaPix
                  ? srv.pix
                  : srv.cartao
                : abaUsaPix
                  ? i.precoPix
                  : i.precoCheio;
              const base = srv?.base ?? i.precoCheio;
              const temDesc = unit < base;
              return (
                <li key={i.variantId} className="py-2 flex justify-between gap-3">
                  <span className="text-primary">
                    {i.nome}
                    {i.composicaoLabel ? (
                      <span className="text-muted-foreground">
                        {" "}
                        · {i.composicaoLabel}
                      </span>
                    ) : null}
                    <span className="text-muted-foreground"> ×{i.quantidade}</span>
                    {srv?.campanha && srv.codigo && (
                      <span className="ml-1 inline-flex items-center gap-0.5 text-[10px] font-bold text-[#07366A] bg-[#FAB82A] px-1.5 py-0.5 rounded-full align-middle">
                        <Tag size={10} aria-hidden="true" /> {srv.codigo}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-right tabular-nums">
                    {temDesc && (
                      <span className="block text-[11px] text-muted-foreground line-through">
                        {formatBRL(base * i.quantidade)}
                      </span>
                    )}
                    <span className="text-primary font-medium">
                      {formatBRL(unit * i.quantidade)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>

          {/* Cupom secreto (código digitado) */}
          <div className="border-t border-border pt-3">
            {cupom ? (
              <div className="flex items-center justify-between gap-2 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
                <span className="inline-flex items-center gap-1.5 text-sm text-green-700 font-medium">
                  <Tag size={14} aria-hidden="true" />
                  Cupom {cupom}
                </span>
                <button
                  type="button"
                  onClick={removerCupom}
                  aria-label="Remover cupom"
                  className="text-green-700 hover:text-secondary transition-colors"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <div>
                <label htmlFor="cupom" className="block text-xs font-medium text-primary mb-1">
                  Cupom de desconto
                </label>
                <div className="flex gap-2">
                  <input
                    id="cupom"
                    value={codigoCupom}
                    onChange={(e) => setCodigoCupom(e.target.value.toUpperCase())}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        aplicarCupom();
                      }
                    }}
                    placeholder="Digite o código"
                    className="flex-1 min-w-0 min-h-11 px-3 rounded-lg border border-border bg-white text-sm text-primary uppercase placeholder:normal-case placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:border-primary focus:ring-primary/30 transition-all"
                  />
                  <button
                    type="button"
                    onClick={aplicarCupom}
                    disabled={aplicandoCupom}
                    className="shrink-0 inline-flex items-center justify-center min-h-11 px-4 rounded-lg bg-primary text-white text-sm font-semibold hover:brightness-110 disabled:opacity-50 transition-all"
                  >
                    {aplicandoCupom ? "…" : "Aplicar"}
                  </button>
                </div>
                {cupomErro && (
                  <p className="text-xs text-red-600 mt-1">{cupomErro}</p>
                )}
              </div>
            )}
          </div>

          {/* Frete grátis — progresso sobre o valor efetivo do cartão */}
          {mostraBarraFreteGratis && (
            <div className="rounded-lg bg-bg-alt p-2.5 space-y-1.5">
              <p className="text-sm font-medium text-primary flex items-center gap-1.5">
                <Truck size={15} className="shrink-0 text-green-600" aria-hidden="true" />
                {freteGratisAplicado
                  ? "Você ganhou frete grátis!"
                  : freteCampanha
                    ? `Faltam ${faltamUnidadesFrete} ${faltamUnidadesFrete === 1 ? "unidade" : "unidades"} para o frete grátis`
                    : `Faltam ${formatBRL(faltaFreteGratis)} para o frete grátis`}
              </p>
              <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-green-500 transition-[width] duration-500"
                  style={{ width: `${freteGratisPct}%` }}
                />
              </div>
            </div>
          )}

          <div className="space-y-1 border-t border-border pt-3 text-sm">
            {/* Subtotal efetivo da aba (Pix ou cartão) — já com campanha/cupom. */}
            <div className="flex justify-between text-muted-foreground">
              <span>Subtotal {abaUsaPix ? "no Pix" : "no cartão"}</span>
              <span className="tabular-nums">{formatBRL(subtotalEfetivoAba)}</span>
            </div>
            {abaUsaPix && economiaPix > 0 && (
              <div className="flex justify-between text-green-700">
                <span>Você economiza no Pix</span>
                <span className="tabular-nums font-medium">
                  − {formatBRL(economiaPix)}
                </span>
              </div>
            )}
            <div className="flex justify-between text-muted-foreground">
              <span>{isRetirada ? "Retirada" : "Frete"}</span>
              {freteGratisAplicado || isRetirada ? (
                <span className="tabular-nums font-semibold text-green-600">
                  Grátis
                </span>
              ) : (
                <span className="tabular-nums">
                  {freteValor != null ? formatBRL(freteValor) : "calcular CEP"}
                </span>
              )}
            </div>
            <div className="flex items-end justify-between pt-2">
              <span className="text-sm font-medium text-primary">
                Total {abaUsaPix ? "no Pix" : "no cartão"}
              </span>
              <span className="text-green-600 text-2xl font-bold tabular-nums">
                {formatBRL(total)}
              </span>
            </div>
            {(aba === "cartao" || aba === "pb_cartao") && (
              <p className="text-[11px] text-muted-foreground text-right">
                À vista ou parcelado no cartão.
              </p>
            )}
          </div>

          {/* Forma de pagamento: Pix (padrão) | Cartão | Mercado Pago */}
          <div className="grid grid-cols-3 gap-2 rounded-lg bg-bg-alt p-1">
            <button
              type="button"
              onClick={() => setAba("pix")}
              className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-md text-sm font-semibold transition-all ${
                aba === "pix"
                  ? "bg-white text-primary shadow-sm"
                  : "text-muted-foreground hover:text-primary"
              }`}
            >
              <QrCode size={15} aria-hidden="true" />
              Pix
            </button>
            <button
              type="button"
              onClick={() => setAba("cartao")}
              className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-md text-sm font-semibold transition-all ${
                aba === "cartao"
                  ? "bg-white text-primary shadow-sm"
                  : "text-muted-foreground hover:text-primary"
              }`}
            >
              <CreditCard size={15} aria-hidden="true" />
              Cartão
            </button>
            <button
              type="button"
              onClick={() => setAba("mp")}
              className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-md text-sm font-semibold transition-all ${
                aba === "mp"
                  ? "bg-white text-primary shadow-sm"
                  : "text-muted-foreground hover:text-primary"
              }`}
            >
              <Wallet size={15} aria-hidden="true" />
              Mercado Pago
            </button>
          </div>

          {/* PagBank (2º adquirente, card-only) — opção extra de cartão pra
              recuperar cartão recusado pela antifraude do MP. Só quando ligado no
              admin E com chave pública configurada. */}
          {pagbank.ativo && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-muted-foreground text-center uppercase tracking-wide">
                cartão recusado? tente por aqui
              </p>
              <button
                type="button"
                onClick={() => setAba("pb_cartao")}
                className={`w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-md text-xs font-semibold transition-all ${
                  aba === "pb_cartao"
                    ? "bg-white text-primary shadow-sm ring-1 ring-border"
                    : "bg-bg-alt text-muted-foreground hover:text-primary"
                }`}
              >
                <CreditCard size={14} aria-hidden="true" />
                Cartão de crédito (PagBank)
              </button>
            </div>
          )}

          {erro && (
            <p role="alert" className="text-xs text-red-700 bg-red-50 rounded-md p-2">
              {erro}
            </p>
          )}

          {aba === "pix" ? (
            <>
              <button
                type="submit"
                disabled={pending}
                className="w-full inline-flex items-center justify-center gap-2 bg-secondary text-white text-sm font-semibold py-3 rounded-pill hover:brightness-110 disabled:opacity-60 disabled:cursor-not-allowed transition-all"
              >
                {pending ? (
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                ) : null}
                {pending ? "Gerando Pix…" : "Pagar com Pix"}
              </button>

              {!isRetirada && !freteValor && !excedeCaixa && !freteFaltando && (
                <p className="text-[11px] text-muted-foreground text-center leading-snug flex items-center justify-center gap-1">
                  <AlertTriangle size={12} aria-hidden="true" />
                  Calcule o frete pelo CEP para concluir.
                </p>
              )}
            </>
          ) : aba === "cartao" ? (
            <div className="space-y-2">
              {!mpPublicKey ? (
                <p className="text-xs text-amber-700">
                  Pagamento com cartão indisponível no momento. Use o Pix.
                </p>
              ) : excedeCaixa ? (
                <p className="text-xs text-amber-700">
                  Acima de {maxPeixes} peixes, finalize no WhatsApp.
                </p>
              ) : freteValor == null ? (
                <p className="text-[11px] text-muted-foreground flex items-center gap-1 leading-snug">
                  <AlertTriangle size={12} aria-hidden="true" />
                  Calcule o frete pelo seu CEP para ver as parcelas do cartão.
                </p>
              ) : (
                <>
                  <p className="text-[11px] text-muted-foreground text-center">
                    Parcele no cartão — veja as opções abaixo.
                  </p>
                  <CardPaymentBrick
                    publicKey={mpPublicKey}
                    amount={totalCartao}
                    maxInstallments={teto}
                    payerEmail={watch("email")}
                    payerTelefone={watch("telefone")}
                    onPagar={onCartao}
                    // A mensagem crua do gateway ("invalid parameter", em
                    // inglês) só assusta. O motivo técnico vai para o registro;
                    // aqui o cliente lê o que fazer agora.
                    onErro={() =>
                      setErro(
                        "Não conseguimos ler os dados do cartão. Confira número, validade, CVV e o CPF do titular, ou pague no Pix (com desconto).",
                      )
                    }
                  />
                </>
              )}

              {recusa && (
                <p
                  role="alert"
                  className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2"
                >
                  {recusa}
                </p>
              )}
            </div>
          ) : aba === "mp" ? (
            // Aba Mercado Pago (Checkout Pro / Wallet)
            <div className="space-y-2">
              {!mpPublicKey ? (
                <p className="text-xs text-amber-700">
                  Pagamento indisponível no momento. Use o Pix.
                </p>
              ) : excedeCaixa ? (
                <p className="text-xs text-amber-700">
                  Acima de {maxPeixes} peixes, finalize no WhatsApp.
                </p>
              ) : !isRetirada && freteValor == null ? (
                <p className="text-[11px] text-muted-foreground flex items-center gap-1 leading-snug">
                  <AlertTriangle size={12} aria-hidden="true" />
                  Calcule o frete pelo seu CEP para continuar.
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onMercadoPago}
                    disabled={pending}
                    className="w-full inline-flex items-center justify-center gap-2 bg-secondary text-white text-sm font-semibold py-3 rounded-pill hover:brightness-110 disabled:opacity-60 disabled:cursor-not-allowed transition-all"
                  >
                    {pending ? (
                      <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Wallet size={16} aria-hidden="true" />
                    )}
                    {pending ? "Abrindo o Mercado Pago…" : "Pagar com Mercado Pago"}
                  </button>
                  <p className="text-[11px] text-muted-foreground text-center leading-snug">
                    Você paga no ambiente do Mercado Pago e volta pra cá.
                  </p>
                </>
              )}
            </div>
          ) : (
            // Cartão via PagBank — checkout hospedado (redireciona pro PagBank)
            <div className="space-y-2">
              {excedeCaixa ? (
                <p className="text-xs text-amber-700">
                  Acima de {maxPeixes} peixes, finalize no WhatsApp.
                </p>
              ) : !isRetirada && freteValor == null ? (
                <p className="text-[11px] text-muted-foreground flex items-center gap-1 leading-snug">
                  <AlertTriangle size={12} aria-hidden="true" />
                  Calcule o frete pelo seu CEP para ver as parcelas do cartão.
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onCartaoPagbank}
                    disabled={pending}
                    className="w-full inline-flex items-center justify-center gap-2 bg-secondary text-white text-sm font-semibold py-3 rounded-pill hover:brightness-110 disabled:opacity-60 disabled:cursor-not-allowed transition-all"
                  >
                    {pending ? (
                      <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <CreditCard size={16} aria-hidden="true" />
                    )}
                    {pending ? "Abrindo o PagBank…" : "Pagar com cartão (PagBank)"}
                  </button>
                  <p className="text-[11px] text-muted-foreground text-center leading-snug">
                    Você paga no ambiente seguro do PagBank e volta pra cá.
                  </p>
                </>
              )}
            </div>
          )}

          <Link
            href="/carrinho"
            className="block text-center text-sm text-muted-foreground hover:text-primary transition-colors"
          >
            Voltar ao carrinho
          </Link>
        </div>
      </form>
    </div>
  );
}

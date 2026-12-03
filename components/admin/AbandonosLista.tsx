"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { MessageCircle, Mail, Footprints, X, Loader2 } from "lucide-react";
import { formatBRL, formatTelefone } from "@/lib/utils/format";
import { dispensarAbandono } from "@/actions/abandonos";
import type { AbandonoListItem } from "@/lib/queries/abandonos";

const dataHora = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "America/Sao_Paulo",
});

function linkWhatsapp(telefone: string): string {
  const d = telefone.replace(/\D/g, "");
  return `https://wa.me/${d.startsWith("55") ? d : `55${d}`}`;
}

export default function AbandonosLista({
  abandonos,
}: {
  abandonos: AbandonoListItem[];
}) {
  const router = useRouter();
  const [dispensando, setDispensando] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const comValor = abandonos.filter((a) => a.valor != null);
  const total = comValor.reduce((s, a) => s + (a.valor ?? 0), 0);

  function dispensar(id: string) {
    setDispensando(id);
    startTransition(async () => {
      const r = await dispensarAbandono(id);
      setDispensando(null);
      if (!r.ok) toast.error(r.error);
      router.refresh();
    });
  }

  if (abandonos.length === 0) {
    return (
      <div className="bg-white border border-gray-200 rounded-lg p-8 text-center">
        <p className="text-sm text-gray-500">Nenhum checkout abandonado agora.</p>
      </div>
    );
  }

  return (
    <div>
      <p className="text-sm text-gray-600 mb-3">
        {abandonos.length === 1
          ? "1 pessoa deu o contato no checkout e não fechou o pedido."
          : `${abandonos.length} pessoas deram o contato no checkout e não fecharam o pedido.`}
        {comValor.length > 0 && (
          <>
            {" "}
            Somam <strong className="text-[#07366A]">{formatBRL(total)}</strong> no Pix, sem frete.
          </>
        )}
      </p>

      <ul className="space-y-3">
        {abandonos.map((a) => (
          <li
            key={a.id}
            className="bg-white border border-gray-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-start gap-3"
          >
            <div className="flex-1 min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-semibold text-[#07366A]">
                  {a.nome ?? "(sem nome)"}
                </span>
                <span className="text-xs text-gray-500">
                  {dataHora.format(a.atualizadoEm)}
                  {a.atualizadoEm.getTime() - a.capturadoEm.getTime() > 30 * 60 * 1000 &&
                    ` · primeira vez em ${dataHora.format(a.capturadoEm)}`}
                </span>
              </div>

              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                {a.telefone && (
                  <a
                    href={linkWhatsapp(a.telefone)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-emerald-700 hover:underline"
                  >
                    <MessageCircle className="w-3.5 h-3.5" aria-hidden="true" />
                    {formatTelefone(a.telefone)}
                  </a>
                )}
                {a.email && (
                  <a
                    href={`mailto:${a.email}`}
                    className="inline-flex items-center gap-1 text-gray-600 hover:underline break-all"
                  >
                    <Mail className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    {a.email}
                  </a>
                )}
                {a.visitanteId && (
                  <Link
                    href={`/admin/visitantes/${a.visitanteId}`}
                    className="inline-flex items-center gap-1 text-gray-600 hover:underline"
                  >
                    <Footprints className="w-3.5 h-3.5" aria-hidden="true" />
                    ver navegação
                  </Link>
                )}
              </div>

              {a.itens ? (
                <ul className="mt-2 text-sm text-gray-700 space-y-0.5">
                  {a.itens.map((it, i) => (
                    <li key={`${it.produtoId}-${i}`}>
                      {it.quantidade}× {it.nome}
                      <span className="text-gray-400"> · {formatBRL(it.precoPix)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-xs text-gray-400">
                  Carrinho não registrado (abandono anterior a esta lista).
                </p>
              )}
            </div>

            <div className="flex sm:flex-col items-center sm:items-end justify-between gap-2 shrink-0">
              <div className="text-right">
                <div className="text-lg font-semibold text-[#07366A]">
                  {a.valor != null ? formatBRL(a.valor) : "—"}
                </div>
                {a.valor != null && (
                  <div className="text-[11px] text-gray-500">no Pix, sem frete</div>
                )}
              </div>
              <button
                type="button"
                onClick={() => dispensar(a.id)}
                disabled={dispensando === a.id}
                className="inline-flex items-center gap-1 text-xs text-gray-500 border border-gray-300 rounded-md px-2.5 py-1 hover:border-[#07366A] hover:text-[#07366A] disabled:opacity-50"
                title="Tira da lista. Se a pessoa voltar ao checkout, aparece de novo."
              >
                {dispensando === a.id ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Dispensar
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

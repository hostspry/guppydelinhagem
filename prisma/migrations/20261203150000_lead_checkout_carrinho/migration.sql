-- Abandono de checkout passa a guardar o carrinho e o valor, e aparece em Pedidos.
ALTER TABLE "LeadCheckout" ADD COLUMN "itens" JSONB;
ALTER TABLE "LeadCheckout" ADD COLUMN "valor" DECIMAL(10,2);
ALTER TABLE "LeadCheckout" ADD COLUMN "visitanteId" TEXT;
ALTER TABLE "LeadCheckout" ADD COLUMN "dispensadoEm" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "LeadCheckout_convertido_dispensadoEm_capturadoEm_idx" ON "LeadCheckout"("convertido", "dispensadoEm", "capturadoEm");

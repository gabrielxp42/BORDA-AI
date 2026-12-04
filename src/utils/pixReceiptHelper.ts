import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { supabase } from '@/integrations/supabase/client';
import type { PixChargeRecord } from '@/services/pixGatewayService';

const ISPB_BANK_MAP: Record<string, string> = {
  '00000000': 'Banco do Brasil',
  '00360305': 'Caixa Econômica Federal',
  '00416968': 'Banco Inter',
  '00517645': 'Banrisul',
  '00795423': 'Banco Original',
  '01023570': 'Banco Safra',
  '01181521': 'Sicredi',
  '02038232': 'Sicoob',
  '04184779': 'Banco Pan',
  '08561701': 'PagBank (PagSeguro)',
  '09089356': 'Efí (Gerencianet)',
  '09516419': 'Neon',
  '10573521': 'Mercado Pago',
  '16501555': 'Stone',
  '18189547': 'InfinitePay',
  '18236120': 'Nubank',
  '19540550': 'Asaas',
  '22896431': 'PicPay',
  '30306294': 'BTG Pactual',
  '31872495': 'C6 Bank',
  '38129006': 'Will Bank',
  '60701190': 'Itaú Unibanco',
  '60746948': 'Bradesco',
  '90400888': 'Santander',
};

/**
 * Decodifica o ISPB de 8 dígitos embutido no EndToEndId do Banco Central (ex: E18236120...).
 */
export function resolveBankNameFromE2E(e2eid?: string | null): string | null {
  if (!e2eid) return null;
  const trimmed = e2eid.trim();
  const match = trimmed.match(/^E(\d{8})/i);
  if (!match) return null;
  const ispb = match[1];
  return ISPB_BANK_MAP[ispb] || `Banco ISPB ${ispb}`;
}

/**
 * Formata CPF ou CNPJ com máscara legível mantendo privacidade caso venha parcialmente oculto.
 */
export function formatMaskDocument(doc?: string | null): string | null {
  if (!doc) return null;
  const digits = doc.replace(/\D/g, '');
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return doc.trim() || null;
}

export async function fetchOrderPixCharges(orderId: string): Promise<PixChargeRecord[]> {
  if (!orderId) return [];
  const { data, error } = await supabase
    .from('pix_charges' as any)
    .select('*')
    .or(`order_id.eq.${orderId},order_ids.cs.{${orderId}}`)
    .eq('status', 'CONCLUIDA')
    .order('paid_at', { ascending: false });

  if (error) {
    console.warn('[pixReceiptHelper] Falha ao carregar comprovantes Pix do pedido:', error.message);
    return [];
  }
  return (data || []) as unknown as PixChargeRecord[];
}

export interface PixReceiptContext {
  orderCode: string;
  clientName: string;
  clientPhone?: string | null;
  companyName: string;
  companyDocument?: string | null;
  companyPhone?: string | null;
  companyAddress?: string | null;
}

const formatBrl = (v: number): string =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0);

const formatFullDateTime = (iso?: string | null): string => {
  if (!iso) return 'Não informado';
  try {
    return format(new Date(iso), "dd/MM/yyyy 'às' HH:mm:ss", { locale: ptBR });
  } catch {
    return String(iso);
  }
};

export function formatPixReceiptWhatsAppText(charge: PixChargeRecord, ctx: PixReceiptContext): string {
  const bankName = resolveBankNameFromE2E(charge.e2eid);
  const maskedDoc = formatMaskDocument(charge.payer_document);
  const paidDateStr = formatFullDateTime(charge.paid_at || charge.created_at);

  const lines = [
    `*COMPROVANTE DE PAGAMENTO PIX — ${ctx.companyName}* ✅`,
    '',
    `📋 *Pedido:* ${ctx.orderCode}`,
    `👤 *Cliente:* ${ctx.clientName}`,
    `💵 *Valor Pago:* *${formatBrl(Number(charge.amount))}*`,
    `⏰ *Pago em:* ${paidDateStr}`,
  ];

  if (bankName) lines.push(`🏦 *Banco Pagador:* ${bankName}`);
  if (charge.payer_name || maskedDoc) {
    lines.push(
      `🪪 *Pagador:* ${[charge.payer_name, maskedDoc].filter(Boolean).join(' • ')}`
    );
  }
  if (charge.e2eid) lines.push(`🔐 *Autenticação Bacen (E2E):*\n${charge.e2eid}`);
  if (charge.txid) lines.push(`🆔 *TXID Sicredi:* ${charge.txid}`);

  lines.push('', 'Recebimento confirmado e baixado automaticamente! 🚀');
  return lines.join('\n');
}

export function printPixReceipt(charge: PixChargeRecord, ctx: PixReceiptContext): void {
  const bankName = resolveBankNameFromE2E(charge.e2eid);
  const maskedDoc = formatMaskDocument(charge.payer_document);
  const paidDateStr = formatFullDateTime(charge.paid_at || charge.created_at);
  const settledDateStr = charge.settled_at ? formatFullDateTime(charge.settled_at) : null;
  const payerInfo = [charge.payer_name, maskedDoc].filter(Boolean).join(' • ');

  const html = `
    <!DOCTYPE html>
    <html lang="pt-BR">
    <head>
      <meta charset="UTF-8" />
      <title>Comprovante Pix ${ctx.orderCode} - ${ctx.companyName}</title>
      <style>
        @page { size: A4; margin: 16mm; }
        * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
        body {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
          background: #ffffff;
          color: #0f172a;
          margin: 0;
          padding: 24px;
        }
        .card {
          max-width: 560px;
          margin: 0 auto;
          border: 1px solid #cbd5e1;
          border-radius: 16px;
          overflow: hidden;
        }
        .top-banner {
          background: linear-gradient(135deg, #059669 0%, #0d9488 100%);
          color: #ffffff;
          padding: 22px 24px;
          text-align: center;
        }
        .badge {
          display: inline-block;
          background: rgba(255,255,255,0.2);
          border: 1px solid rgba(255,255,255,0.35);
          padding: 4px 12px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.6px;
          text-transform: uppercase;
          margin-bottom: 8px;
        }
        .title { font-size: 20px; font-weight: 900; margin: 0; }
        .subtitle { font-size: 12px; opacity: 0.9; margin-top: 4px; }
        .amount-box {
          background: #ecfdf5;
          border-bottom: 1px solid #d1fae5;
          padding: 18px 24px;
          text-align: center;
        }
        .amount-label {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.8px;
          color: #047857;
        }
        .amount-value {
          font-size: 32px;
          font-weight: 900;
          color: #065f46;
          margin-top: 4px;
        }
        .rows { padding: 18px 24px; }
        .row {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 16px;
          padding: 10px 0;
          border-bottom: 1px dashed #e2e8f0;
          font-size: 12.5px;
        }
        .row:last-child { border-bottom: none; }
        .label { color: #64748b; font-weight: 600; flex-shrink: 0; }
        .value { color: #0f172a; font-weight: 700; text-align: right; word-break: break-all; }
        .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
        .footer {
          background: #f8fafc;
          border-top: 1px solid #e2e8f0;
          padding: 14px 24px;
          text-align: center;
          font-size: 11px;
          color: #64748b;
        }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="top-banner">
          <div class="badge">✓ Pix Sicredi Verificado • Banco Central</div>
          <h1 class="title">Comprovante de Pagamento Pix</h1>
          <div class="subtitle">${ctx.companyName}${ctx.companyDocument ? ` • CNPJ/CPF: ${ctx.companyDocument}` : ''}</div>
        </div>

        <div class="amount-box">
          <div class="amount-label">Valor Recebido</div>
          <div class="amount-value">${formatBrl(Number(charge.amount))}</div>
        </div>

        <div class="rows">
          <div class="row">
            <span class="label">Referência / Pedido</span>
            <span class="value">${ctx.orderCode}</span>
          </div>
          <div class="row">
            <span class="label">Cliente</span>
            <span class="value">${ctx.clientName}</span>
          </div>
          <div class="row">
            <span class="label">Data e Hora do Pagamento</span>
            <span class="value">${paidDateStr}</span>
          </div>
          ${settledDateStr ? `
          <div class="row">
            <span class="label">Baixa Automática no Sistema</span>
            <span class="value">${settledDateStr}</span>
          </div>` : ''}
          ${bankName ? `
          <div class="row">
            <span class="label">Banco Pagador</span>
            <span class="value">${bankName}</span>
          </div>` : ''}
          ${payerInfo ? `
          <div class="row">
            <span class="label">Pagador</span>
            <span class="value">${payerInfo}</span>
          </div>` : ''}
          ${charge.e2eid ? `
          <div class="row">
            <span class="label">Autenticação Bacen (EndToEndId)</span>
            <span class="value mono">${charge.e2eid}</span>
          </div>` : ''}
          ${charge.txid ? `
          <div class="row">
            <span class="label">TXID Sicredi</span>
            <span class="value mono">${charge.txid}</span>
          </div>` : ''}
        </div>

        <div class="footer">
          Comprovante emitido eletronicamente por ${ctx.companyName}
          ${ctx.companyPhone ? ` • Atendimento: ${ctx.companyPhone}` : ''}
          ${ctx.companyAddress ? `<br/>${ctx.companyAddress}` : ''}
        </div>
      </div>
    </body>
    </html>
  `;

  const existing = document.getElementById('borda-pix-receipt-iframe');
  if (existing) existing.remove();

  const iframe = document.createElement('iframe');
  iframe.id = 'borda-pix-receipt-iframe';
  iframe.style.visibility = 'hidden';
  iframe.style.position = 'fixed';
  document.body.appendChild(iframe);

  const frameDoc = iframe.contentWindow?.document || iframe.contentDocument;
  if (!frameDoc) return;
  frameDoc.open();
  frameDoc.write(html);
  frameDoc.close();

  setTimeout(() => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
  }, 350);
}

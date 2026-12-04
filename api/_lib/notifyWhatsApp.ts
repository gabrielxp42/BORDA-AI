import { getSupabaseAdmin } from './supabaseAdmin.js';

export interface NotifyBordaPaymentInput {
  userId: string;
  clientName?: string | null;
  clientPhone?: string | null;
  summary: string;
  paidAmount: number;
  paidAtIso: string;
  isSignal?: boolean;
  isInstallment?: boolean;
  remainingAmount?: number | null;
  payerName?: string | null;
  e2eid?: string | null;
}

const ISPB_BANKS: Record<string, string> = {
  '00000000': 'Banco do Brasil',
  '00360305': 'Caixa Econômica',
  '60701190': 'Itaú Unibanco',
  '60746948': 'Bradesco',
  '90400888': 'Santander',
  '01181521': 'Sicredi',
  '02038232': 'Sicoob',
  '18236120': 'Nubank',
  '10573521': 'Mercado Pago',
  '00416968': 'Banco Inter',
  '31872495': 'C6 Bank',
  '08561701': 'PagBank',
  '22896431': 'PicPay',
  '30306294': 'BTG Pactual',
  '16501555': 'Stone',
  '59285411': 'Banco Pan',
  '58160789': 'Banco Safra',
  '92702067': 'Banrisul',
  '20855875': 'Neon',
  '37880206': 'Cora',
  '19540550': 'Asaas',
  '13140088': 'Acesso / Bankly',
  '04902979': 'Banco da Amazônia',
  '07237373': 'Banco do Nordeste',
};

function decodeIspbBankFromE2E(e2eid?: string | null): string | null {
  if (!e2eid) return null;
  const clean = String(e2eid).trim().toUpperCase();
  if (!clean.startsWith('E') || clean.length < 9) return null;
  const ispb = clean.slice(1, 9);
  return ISPB_BANKS[ispb] || null;
}

function normalizeWhatsAppTarget(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@g.us') || trimmed.includes('@s.whatsapp.net')) return trimmed;
  if (/^\d{10,}-\d{6,}$/.test(trimmed)) return `${trimmed}@g.us`;
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('120363') && digits.length >= 15) return `${digits}@g.us`;
  if (digits.length < 10) return null;
  return digits.startsWith('55') ? digits : `55${digits}`;
}

function formatBrl(val: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val || 0);
}

function formatBrDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

async function sendEvolutionTextServer(params: {
  apiUrl: string;
  apiKey: string;
  instanceId: string;
  phone: string;
  text: string;
}): Promise<boolean> {
  const cleanUrl = params.apiUrl.replace(/\/$/, '');
  const resp = await fetch(`${cleanUrl}/message/sendText/${encodeURIComponent(params.instanceId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: params.apiKey,
    },
    body: JSON.stringify({
      number: params.phone,
      text: params.text,
      delay: 1200,
      linkPreview: false,
    }),
  });
  return resp.ok;
}

/**
 * Envia recibo automático para o cliente e alerta executivo da Gabi para o patrão (owner_phone)
 * assim que um pagamento Pix Sicredi é confirmado no backend do BORDA-AI.
 * Falhas de WhatsApp são apenas logadas para nunca impedir a baixa financeira.
 */
export async function notifyBordaPaymentReceived(input: NotifyBordaPaymentInput): Promise<void> {
  try {
    const admin = getSupabaseAdmin();

    const { data: userProfile } = await admin
      .from('profiles')
      .select('whatsapp_instance_id, whatsapp_api_url, whatsapp_api_key')
      .eq('id', input.userId)
      .maybeSingle();

    const instanceId = userProfile?.whatsapp_instance_id?.trim();
    let apiUrl = userProfile?.whatsapp_api_url?.trim();
    let apiKey = userProfile?.whatsapp_api_key?.trim();

    if (!instanceId) {
      console.warn('[notifyWhatsApp] Usuário sem whatsapp_instance_id configurada; pulando avisos.');
      return;
    }

    if (!apiUrl || !apiKey) {
      const { data: globalCred } = await admin
        .from('profiles')
        .select('whatsapp_api_url, whatsapp_api_key')
        .not('whatsapp_api_url', 'is', null)
        .not('whatsapp_api_key', 'is', null)
        .limit(1)
        .maybeSingle();

      apiUrl = apiUrl || globalCred?.whatsapp_api_url?.trim();
      apiKey = apiKey || globalCred?.whatsapp_api_key?.trim();
    }

    if (!apiUrl || !apiKey) {
      console.warn('[notifyWhatsApp] Credenciais Evolution API ausentes; pulando avisos.');
      return;
    }

    const { data: userSettings } = await admin
      .from('company_settings')
      .select('system_name, owner_phone, gabi_executive_config')
      .eq('id', input.userId)
      .maybeSingle();

    const settingsRow = userSettings || (
      await admin
        .from('company_settings')
        .select('system_name, owner_phone, gabi_executive_config')
        .eq('id', 'default')
        .maybeSingle()
    ).data;

    const systemName = settingsRow?.system_name || 'GUAÇU BORDADOS';
    const execCfg = (settingsRow?.gabi_executive_config && typeof settingsRow.gabi_executive_config === 'object')
      ? (settingsRow.gabi_executive_config as Record<string, unknown>)
      : {};
    const notifyOwnerEnabled = execCfg.notifyOwnerOnPayment !== false;

    const ownerTarget = normalizeWhatsAppTarget(settingsRow?.owner_phone);
    const clientPhone = normalizeWhatsAppTarget(input.clientPhone);
    const clientLabel = input.clientName || input.payerName || 'Cliente';
    const remaining = Number(input.remainingAmount || 0);
    const bankName = decodeIspbBankFromE2E(input.e2eid);

    const statusLabel = input.isSignal
      ? `ENTRADA / SINAL (${formatBrl(input.paidAmount)})`
      : input.isInstallment
      ? `PARCELA QUITADA (${formatBrl(input.paidAmount)})`
      : `QUITADO 100% (${formatBrl(input.paidAmount)})`;

    const remainingLine =
      input.isSignal && remaining > 0
        ? `\n📌 *Saldo restante:* ${formatBrl(remaining)}`
        : '';

    const bankLine = bankName ? `\n🏦 *Banco:* ${bankName}` : '';

    if (clientPhone) {
      const clientMsg =
        `*${systemName}* — Confirmamos o recebimento do seu pagamento via Pix! ✅\n\n` +
        `👤 *Cliente:* ${clientLabel}\n` +
        `📋 *Referência:* ${input.summary}\n` +
        `💰 *Status:* ${statusLabel}${remainingLine}\n` +
        `💳 *Forma:* PIX Automático (Sicredi)${bankLine}\n` +
        `⏰ *Data/Hora:* ${formatBrDateTime(input.paidAtIso)}\n\n` +
        `Agradecemos a preferência! Qualquer dúvida, estamos à disposição.`;

      await sendEvolutionTextServer({
        apiUrl,
        apiKey,
        instanceId,
        phone: clientPhone,
        text: clientMsg,
      }).catch((e) => console.warn('[notifyWhatsApp] Erro ao enviar recibo ao cliente:', e));
    }

    if (notifyOwnerEnabled && ownerTarget && ownerTarget !== clientPhone) {
      const ownerMsg =
        `💰 *PIX AUTOMÁTICO RECEBIDO — Gabi (${systemName})*\n\n` +
        `👤 *Cliente:* ${clientLabel}\n` +
        `📌 *Referência:* ${input.summary}\n` +
        `💵 *Valor recebido:* *${formatBrl(input.paidAmount)}*\n` +
        `✅ *Status:* ${statusLabel}${remainingLine}${bankLine}\n` +
        `⏰ *Horário:* ${formatBrDateTime(input.paidAtIso)}\n\n` +
        `Baixa já registrada automaticamente no caixa! 🚀`;

      await sendEvolutionTextServer({
        apiUrl,
        apiKey,
        instanceId,
        phone: ownerTarget,
        text: ownerMsg,
      }).catch((e) => console.warn('[notifyWhatsApp] Erro ao notificar patrão via Gabi:', e));
    }
  } catch (err) {
    console.warn('[notifyWhatsApp] Erro inesperado ao notificar pagamento:', err);
  }
}

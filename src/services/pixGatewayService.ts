import { supabase } from '@/integrations/supabase/client';
import { sendEvolutionText } from '@/services/whatsappService';
import { getStoredTemplates, formatEmbroideryTemplate } from '@/services/whatsappTemplatesService';
import { outstandingOrderAmount } from '@/utils/paymentHelper';
import { renderQrCodePngDataUrl } from '@/utils/qrCodePng';

export interface PixGatewayPublicConfig {
  configured: boolean;
  gateway: {
    id: string;
    provider: 'sicredi_pix' | 'mercadopago';
    environment: 'production' | 'sandbox';
    display_name: string | null;
    pix_key: string | null;
    cooperativa: string | null;
    conta: string | null;
    webhook_url: string | null;
    webhook_registered_at: string | null;
    is_active: boolean;
    last_tested_at: string | null;
    last_test_status: string | null;
    last_test_message: string | null;
    updated_at: string;
  } | null;
  credentialsStatus: {
    hasClientId: boolean;
    hasClientSecret: boolean;
    hasCertPem: boolean;
    hasKeyPem: boolean;
    hasCaPem: boolean;
    usingEnvFallback: boolean;
    envPixKey: string | null;
  };
}

export interface PixChargeRecord {
  id: string;
  user_id: string;
  gateway_id: string | null;
  provider: string;
  order_id: string | null;
  order_ids: string[];
  transaction_ids?: string[];
  client_id: string | null;
  txid: string;
  e2eid: string | null;
  amount: number;
  status: string;
  pix_copia_e_cola: string | null;
  location: string | null;
  expires_at: string | null;
  paid_at: string | null;
  payer_name: string | null;
  payer_document: string | null;
  settled_at: string | null;
  created_at: string;
}

async function getAuthHeaders(): Promise<HeadersInit> {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) {
    throw new Error('Sessao expirada. Faca login novamente.');
  }
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders();
  const resp = await fetch(url, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers || {}),
    },
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || `Erro HTTP ${resp.status}`);
  }
  return json as T;
}

export async function getPixConfig(): Promise<PixGatewayPublicConfig> {
  return apiRequest<PixGatewayPublicConfig>('/api/pix/config', { method: 'GET' });
}

export async function savePixConfig(payload: {
  environment?: 'production' | 'sandbox';
  display_name?: string;
  pix_key?: string;
  cooperativa?: string;
  conta?: string;
  is_active?: boolean;
  clientId?: string;
  clientSecret?: string;
  certPem?: string;
  keyPem?: string;
  caPem?: string;
}): Promise<PixGatewayPublicConfig & { ok: boolean }> {
  return apiRequest('/api/pix/config', {
    method: 'POST',
    body: JSON.stringify({ action: 'save', ...payload }),
  });
}

export async function testPixConnection(): Promise<{
  ok: boolean;
  message: string;
  webhookConfiguredUrl?: string | null;
  webhookMatchesDirect?: boolean;
}> {
  return apiRequest('/api/pix/config', {
    method: 'POST',
    body: JSON.stringify({ action: 'test' }),
  });
}

export async function registerPixWebhook(webhookUrl?: string): Promise<{ ok: boolean; webhookUrl: string }> {
  return apiRequest('/api/pix/config', {
    method: 'POST',
    body: JSON.stringify({ action: 'register_webhook', webhookUrl }),
  });
}

export async function createPixCharge(input: {
  orderId?: string;
  orderIds?: string[];
  transactionId?: string;
  transactionIds?: string[];
  clientId?: string;
  amount: number;
  description: string;
  expirationSeconds?: number;
}): Promise<{ charge: PixChargeRecord }> {
  return apiRequest('/api/pix/charge', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getPixChargeStatus(txid: string): Promise<{ charge: PixChargeRecord; liveStatus?: string }> {
  return apiRequest(`/api/pix/charge?txid=${encodeURIComponent(txid)}`, {
    method: 'GET',
  });
}

export interface ReconcilePixResponse {
  ok: boolean;
  hoursBack?: number;
  checkedReceivedCount: number;
  checkedOpenChargesCount?: number;
  settledCount: number;
  reconciledAlreadyPaidCount?: number;
  settledTxids: string[];
  reconciledAlreadyPaidTxids?: string[];
  webhookHealth?: Array<{
    pixKey: string | null;
    liveWebhookUrlMasked: string | null;
    expectedWebhookUrlMasked: string;
    matched: boolean;
    healed: boolean;
    error?: string;
  }>;
  errors?: string[];
}

export async function reconcilePixCharges(
  hoursBack = 48,
  options?: { autoHealWebhook?: boolean; verifyOpenCharges?: boolean }
): Promise<ReconcilePixResponse> {
  return apiRequest('/api/pix/reconcile', {
    method: 'POST',
    body: JSON.stringify({
      hoursBack,
      ...(options?.autoHealWebhook !== undefined ? { autoHealWebhook: options.autoHealWebhook } : {}),
      ...(options?.verifyOpenCharges !== undefined ? { verifyOpenCharges: options.verifyOpenCharges } : {}),
    }),
  });
}

let cachedActiveStatus: { value: boolean; expiresAt: number } | null = null;

export async function isPixGatewayActive(): Promise<boolean> {
  const now = Date.now();
  if (cachedActiveStatus && cachedActiveStatus.expiresAt > now) {
    return cachedActiveStatus.value;
  }
  try {
    const cfg = await getPixConfig();
    const active = Boolean(cfg.configured && cfg.gateway?.is_active !== false);
    cachedActiveStatus = { value: active, expiresAt: now + 60_000 };
    return active;
  } catch {
    return false;
  }
}

export async function sendAutoPixViaEvolution(input: {
  orderId?: string;
  orderIds?: string[];
  transactionId?: string;
  transactionIds?: string[];
  clientId?: string;
  customerName?: string;
  phone: string;
  amount: number;
  description: string;
  skipIntro?: boolean;
}): Promise<PixChargeRecord> {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Valor precisa ser maior que zero para gerar Pix Automático.');
  }

  const { charge } = await createPixCharge({
    orderId: input.orderId,
    orderIds: input.orderIds,
    transactionId: input.transactionId,
    transactionIds: input.transactionIds,
    clientId: input.clientId,
    amount,
    description: input.description,
    expirationSeconds: 604800,
  });

  const brcode = charge.pix_copia_e_cola;
  if (!brcode) {
    throw new Error('Sicredi não retornou o código Pix Copia e Cola.');
  }

  // No WhatsApp o cliente já está no celular: não enviamos imagem de QR Code (ninguém consegue
  // escanear a própria tela). Enviamos apenas texto limpo + mensagem isolada só com o Copia e Cola bruto.
  if (!input.skipIntro) {
    const tpl = getStoredTemplates().find((t) => t.id === 'tpl_pix_automatico');
    const summaryText = tpl
      ? formatEmbroideryTemplate(tpl.templateText, {
          nome_cliente: input.customerName || 'Cliente',
          nome_matriz: input.description,
          numero_pedido: input.orderId ? input.orderId.slice(0, 6) : 'Avulso',
          valor_total: `R$ ${amount.toFixed(2)}`,
        })
      : `💳 *Pix Automático (Sicredi)*\n📌 ${input.description}\n💵 *Valor:* *R$ ${amount.toFixed(2)}*\n\n👇 Copie o código da mensagem abaixo e cole no app do seu banco. A baixa é automática! ✅`;

    await sendEvolutionText(input.phone, summaryText);
    await new Promise((r) => setTimeout(r, 500));
  }

  await sendEvolutionText(input.phone, brcode, { raw: true });

  return charge;
}

export interface PrintPixQrInfo {
  qrDataUrl: string;
  brcode: string;
  amount: number;
  expiresAt: string | null;
  txid: string;
}

/**
 * Resolve ou reaproveita uma cobrança Pix ATIVA do pedido para exibição em Nota A4 ou Cupom 80mm.
 * Retorna `null` imediatamente se o tenant não tiver gateway Pix ativo ou se o pedido já estiver quitado.
 */
export async function resolveBordaOrderPixQrForPrint(input: {
  orderId?: string | null;
  orderNumber?: string | number;
  totalAmount: number;
  paymentStatus?: string;
  notes?: string | null;
}): Promise<PrintPixQrInfo | null> {
  if (!input.orderId) return null;
  const pendingAmount = outstandingOrderAmount({
    id: input.orderId,
    payment_status: input.paymentStatus,
    total_amount: input.totalAmount,
    notes: input.notes,
  });
  if (!Number.isFinite(pendingAmount) || pendingAmount <= 0) return null;

  try {
    const active = await isPixGatewayActive();
    if (!active) return null;

    const orderLabel = input.orderNumber ? `#${input.orderNumber}` : `#${input.orderId.slice(0, 6)}`;
    const { charge } = await createPixCharge({
      orderId: input.orderId,
      amount: pendingAmount,
      description: `Pedido ${orderLabel}`,
      expirationSeconds: 604800,
    });

    const brcode = charge?.pix_copia_e_cola;
    if (!brcode) return null;

    const qrDataUrl = await renderQrCodePngDataUrl(brcode, 260);
    return {
      qrDataUrl,
      brcode,
      amount: Number(charge.amount || pendingAmount),
      expiresAt: charge.expires_at ?? null,
      txid: charge.txid,
    };
  } catch (err) {
    console.warn('[pixGatewayService] Nao foi possivel anexar QR Pix na impressao:', err);
    return null;
  }
}

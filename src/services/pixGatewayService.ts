import { supabase } from '@/integrations/supabase/client';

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

export async function testPixConnection(): Promise<{ ok: boolean; message: string; webhookConfiguredUrl?: string | null }> {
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

export async function reconcilePixCharges(hoursBack = 24): Promise<{
  ok: boolean;
  checkedReceivedCount: number;
  settledCount: number;
  settledTxids: string[];
}> {
  return apiRequest('/api/pix/reconcile', {
    method: 'POST',
    body: JSON.stringify({ hoursBack }),
  });
}

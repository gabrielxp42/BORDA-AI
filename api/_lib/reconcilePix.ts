import {
  getSicrediCharge,
  getSicrediWebhook,
  listSicrediReceivedPixChunked,
  maskWebhookUrlSecret,
  registerSicrediWebhook,
  resolveSicrediCredentials,
} from './providers/sicrediPix.js';
import type { ConsultChargeResult, PaymentGatewayRow, ReceivedPixItem } from './providers/types.js';
import { settleBordaCharge, type SettleBordaInput, type SettleBordaResult } from './settleOrder.js';
import { getSupabaseAdmin } from './supabaseAdmin.js';

export const DEFAULT_BORDA_WEBHOOK_URL = 'https://borda-ai.vercel.app/api/pix/webhook';

export interface WebhookHealthReport {
  pixKey: string | null;
  liveWebhookUrlMasked: string | null;
  expectedWebhookUrlMasked: string;
  matched: boolean;
  healed: boolean;
  error?: string;
}

export interface ReconcilePixDeps {
  admin?: Pick<ReturnType<typeof getSupabaseAdmin>, 'from'>;
  listReceived?: (gateway: PaymentGatewayRow | null, hoursBack: number) => Promise<ReceivedPixItem[]>;
  getCharge?: (gateway: PaymentGatewayRow | null, txid: string) => Promise<ConsultChargeResult>;
  getWebhook?: (gateway: PaymentGatewayRow | null) => Promise<{ configured: boolean; webhookUrl: string | null; status: number }>;
  registerWebhook?: (gateway: PaymentGatewayRow | null, webhookUrl: string) => Promise<Record<string, unknown>>;
  settle?: (input: SettleBordaInput) => Promise<SettleBordaResult>;
}

export interface ReconcilePixOptions {
  userId?: string;
  hoursBack?: number;
  autoHealWebhook?: boolean;
  verifyStaleOpenChargesLimit?: number;
  deps?: ReconcilePixDeps;
}

export interface ReconcilePixReport {
  ok: boolean;
  hoursBack: number;
  checkedReceivedCount: number;
  checkedOpenChargesCount: number;
  settledCount: number;
  reconciledAlreadyPaidCount: number;
  settledTxids: string[];
  reconciledAlreadyPaidTxids: string[];
  webhookHealth: WebhookHealthReport[];
  errors: string[];
}

export function resolveDirectBordaWebhookUrl(overrideUrl?: string): {
  finalUrl: string;
  maskedUrl: string;
  baseUrl: string;
} {
  const rawBase =
    overrideUrl?.trim() ||
    process.env.BORDA_DIRECT_WEBHOOK_URL?.trim() ||
    DEFAULT_BORDA_WEBHOOK_URL;

  const parsed = new URL(rawBase);
  const secret = (process.env.PIX_WEBHOOK_SECRET || '').trim();
  if (secret && !parsed.searchParams.has('secret')) {
    parsed.searchParams.set('secret', secret);
  }

  const finalUrl = parsed.toString();
  const baseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  const maskedUrl = maskWebhookUrlSecret(finalUrl) || baseUrl;

  return { finalUrl, maskedUrl, baseUrl };
}

export function isDirectBordaWebhookUrl(
  url: string | null | undefined,
  expectedBaseUrl: string = resolveDirectBordaWebhookUrl().baseUrl
): boolean {
  if (!url || !url.trim()) return false;
  try {
    const actual = new URL(url.trim());
    const expected = new URL(expectedBaseUrl);
    const actualNorm = `${actual.origin}${actual.pathname}`.replace(/\/+$/, '').toLowerCase();
    const expectedNorm = `${expected.origin}${expected.pathname}`.replace(/\/+$/, '').toLowerCase();
    return actualNorm === expectedNorm;
  } catch {
    return false;
  }
}

export async function ensureBordaWebhookHealthy(
  admin: Pick<ReturnType<typeof getSupabaseAdmin>, 'from'>,
  gateway: PaymentGatewayRow | null,
  options?: {
    autoHeal?: boolean;
    getWebhook?: ReconcilePixDeps['getWebhook'];
    registerWebhook?: ReconcilePixDeps['registerWebhook'];
  }
): Promise<WebhookHealthReport> {
  const expected = resolveDirectBordaWebhookUrl();
  const pixKey = (gateway?.pix_key || process.env.SICREDI_PIX_KEY || '').trim() || null;

  if (!pixKey) {
    return {
      pixKey: null,
      liveWebhookUrlMasked: null,
      expectedWebhookUrlMasked: expected.maskedUrl,
      matched: false,
      healed: false,
      error: 'Chave Pix nao configurada.',
    };
  }

  const effectiveGateway: PaymentGatewayRow = gateway
    ? { ...gateway, pix_key: pixKey }
    : {
        id: 'env-default',
        user_id: 'env',
        provider: 'sicredi_pix',
        environment: 'production',
        display_name: 'Sicredi Pix (Env)',
        pix_key: pixKey,
        cooperativa: null,
        conta: null,
        webhook_url: null,
        webhook_registered_at: null,
        is_active: true,
        secrets_encrypted: null,
        last_tested_at: null,
        last_test_status: null,
        last_test_message: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

  const getWh = options?.getWebhook || ((gw) => getSicrediWebhook(gw));
  const regWh = options?.registerWebhook || ((gw, url) => registerSicrediWebhook(gw, url));

  try {
    const live = await getWh(effectiveGateway);
    const matched = isDirectBordaWebhookUrl(live.webhookUrl, expected.baseUrl);
    let healed = false;
    let liveMasked = maskWebhookUrlSecret(live.webhookUrl);

    if (!matched && options?.autoHeal) {
      await regWh(effectiveGateway, expected.finalUrl);
      healed = true;
      liveMasked = expected.maskedUrl;

      const nowIso = new Date().toISOString();
      await admin
        .from('payment_gateways')
        .update({
          webhook_url: expected.maskedUrl,
          webhook_registered_at: nowIso,
          last_tested_at: nowIso,
          last_test_status: 'success',
          last_test_message: 'Webhook direto BORDA-AI validado/re-registrado automaticamente',
        })
        .eq('provider', 'sicredi_pix')
        .eq('pix_key', pixKey);
    }

    return {
      pixKey,
      liveWebhookUrlMasked: liveMasked,
      expectedWebhookUrlMasked: expected.maskedUrl,
      matched: matched || healed,
      healed,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      pixKey,
      liveWebhookUrlMasked: null,
      expectedWebhookUrlMasked: expected.maskedUrl,
      matched: false,
      healed: false,
      error: msg,
    };
  }
}

function buildEnvFallbackGateway(userId?: string): PaymentGatewayRow | null {
  const envKey = process.env.SICREDI_PIX_KEY?.trim();
  if (!envKey) return null;
  const now = new Date().toISOString();
  return {
    id: 'env-default',
    user_id: userId || 'env',
    provider: 'sicredi_pix',
    environment: 'production',
    display_name: 'Sicredi Pix (Env)',
    pix_key: envKey,
    cooperativa: null,
    conta: null,
    webhook_url: null,
    webhook_registered_at: null,
    is_active: true,
    secrets_encrypted: null,
    last_tested_at: null,
    last_test_status: null,
    last_test_message: null,
    created_at: now,
    updated_at: now,
  };
}

export async function reconcilePixChargesCore(options: ReconcilePixOptions = {}): Promise<ReconcilePixReport> {
  const deps = options.deps || {};
  const admin = deps.admin || getSupabaseAdmin();
  const listReceived = deps.listReceived || ((gw, hb) => listSicrediReceivedPixChunked(gw, hb));
  const getCharge = deps.getCharge || ((gw, txid) => getSicrediCharge(gw, txid));
  const settle = deps.settle || settleBordaCharge;

  const hoursBack = Math.min(Math.max(Number(options.hoursBack) || 24, 1), 168);
  const openLimit = options.verifyStaleOpenChargesLimit ?? 15;

  let gwQuery = admin
    .from('payment_gateways')
    .select('*')
    .eq('provider', 'sicredi_pix')
    .eq('is_active', true);

  if (options.userId) {
    gwQuery = gwQuery.eq('user_id', options.userId);
  }

  const { data: gatewayRows, error: gwErr } = await gwQuery;
  if (gwErr) {
    throw new Error(`Erro ao carregar gateways Sicredi para conciliacao: ${gwErr.message}`);
  }

  const rawGateways = (gatewayRows || []) as PaymentGatewayRow[];
  const gatewaysToCheck: Array<PaymentGatewayRow | null> =
    rawGateways.length > 0 ? rawGateways : [buildEnvFallbackGateway(options.userId)].filter(Boolean);

  if (gatewaysToCheck.length === 0) {
    return {
      ok: true,
      hoursBack,
      checkedReceivedCount: 0,
      checkedOpenChargesCount: 0,
      settledCount: 0,
      reconciledAlreadyPaidCount: 0,
      settledTxids: [],
      reconciledAlreadyPaidTxids: [],
      webhookHealth: [],
      errors: [],
    };
  }

  // Deduplica chamadas à API do Sicredi quando múltiplos usuários compartilham a mesma chave e credencial
  const uniqueByKeyAndCred = new Map<string, PaymentGatewayRow | null>();
  for (const gw of gatewaysToCheck) {
    const creds = resolveSicrediCredentials(gw);
    const pixKey = (gw?.pix_key || process.env.SICREDI_PIX_KEY || '').trim();
    const dedupKey = `${pixKey}|${creds.environment}|${creds.clientId}|${gw?.secrets_encrypted ? gw.id : 'env'}`;
    if (!uniqueByKeyAndCred.has(dedupKey)) {
      uniqueByKeyAndCred.set(dedupKey, gw ? { ...gw, pix_key: pixKey || gw.pix_key } : null);
    }
  }

  const webhookHealth: WebhookHealthReport[] = [];
  const errors: string[] = [];
  const settledSet = new Set<string>();
  const reconciledAlreadyPaidSet = new Set<string>();
  const receivedItemsAll: ReceivedPixItem[] = [];
  const seenE2eOrTxid = new Set<string>();

  for (const gw of uniqueByKeyAndCred.values()) {
    if (options.autoHealWebhook) {
      const health = await ensureBordaWebhookHealthy(admin, gw, {
        autoHeal: true,
        getWebhook: deps.getWebhook,
        registerWebhook: deps.registerWebhook,
      });
      webhookHealth.push(health);
      if (health.error) {
        errors.push(`[webhook:${health.pixKey || 'sem-chave'}] ${health.error}`);
      }
    }

    try {
      const items = await listReceived(gw, hoursBack);
      for (const item of items) {
        const key = item.endToEndId || item.txid || '';
        if (key && seenE2eOrTxid.has(key)) continue;
        if (key) seenE2eOrTxid.add(key);
        receivedItemsAll.push(item);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[listReceived:${gw?.pix_key || 'env'}] ${msg}`);
    }
  }

  // Camada 1: Baixa em massa com base nos Pix recebidos no extrato da API do Sicredi
  const txidsFromBank = Array.from(
    new Set(receivedItemsAll.map((p) => p.txid).filter((v): v is string => Boolean(v)))
  );

  if (txidsFromBank.length > 0) {
    let openQuery = admin
      .from('pix_charges')
      .select('txid')
      .in('txid', txidsFromBank)
      .is('settled_at', null);

    if (options.userId) {
      openQuery = openQuery.eq('user_id', options.userId);
    }

    const { data: openMatches, error: openErr } = await openQuery;
    if (openErr) {
      errors.push(`[openMatches] ${openErr.message}`);
    } else {
      const openSet = new Set((openMatches || []).map((c) => String(c.txid)));
      for (const item of receivedItemsAll) {
        if (!item.txid || !openSet.has(item.txid)) continue;
        try {
          const result = await settle({
            txid: item.txid,
            e2eid: item.endToEndId,
            paidAt: item.horario,
            paidAmount: Number(item.valor),
            payerName: item.pagador?.nome || null,
            payerDocument: item.pagador?.cpf || item.pagador?.cnpj || null,
            rawPayload: item,
          });
          if (result.settled && !result.alreadySettled) {
            if (result.reconciledAlreadyPaid) {
              reconciledAlreadyPaidSet.add(item.txid);
            } else {
              settledSet.add(item.txid);
            }
          }
          openSet.delete(item.txid);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`[settle:${item.txid}] ${msg}`);
        }
      }
    }
  }

  // Camada 2: Fallback individual para cobranças ATIVA ainda não liquidadas (ex: além de 7d no extrato)
  let checkedOpenChargesCount = 0;
  if (openLimit > 0) {
    const eightDaysAgoIso = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    let staleQuery = admin
      .from('pix_charges')
      .select('id, user_id, gateway_id, txid, status')
      .eq('status', 'ATIVA')
      .is('settled_at', null)
      .gte('created_at', eightDaysAgoIso)
      .order('created_at', { ascending: false })
      .limit(openLimit);

    if (options.userId) {
      staleQuery = staleQuery.eq('user_id', options.userId);
    }

    const { data: staleCharges, error: staleErr } = await staleQuery;
    if (staleErr) {
      errors.push(`[staleCharges] ${staleErr.message}`);
    } else {
      const gwById = new Map(rawGateways.map((g) => [g.id, g]));
      const gwByUser = new Map(rawGateways.map((g) => [g.user_id, g]));

      for (const charge of staleCharges || []) {
        const txid = String(charge.txid || '');
        if (!txid || settledSet.has(txid) || reconciledAlreadyPaidSet.has(txid)) continue;
        checkedOpenChargesCount++;

        const gw =
          (charge.gateway_id ? gwById.get(String(charge.gateway_id)) : undefined) ||
          gwByUser.get(String(charge.user_id)) ||
          gatewaysToCheck[0] ||
          null;

        try {
          const live = await getCharge(gw, txid);
          if (live.paid) {
            const result = await settle({
              txid,
              e2eid: live.e2eid,
              paidAt: live.paidAt,
              paidAmount: live.paidAmount,
              payerName: live.payerName,
              payerDocument: live.payerDocument,
              rawPayload: live.raw,
            });
            if (result.settled && !result.alreadySettled) {
              if (result.reconciledAlreadyPaid) {
                reconciledAlreadyPaidSet.add(txid);
              } else {
                settledSet.add(txid);
              }
            }
          } else if (
            live.status &&
            live.status !== charge.status &&
            (live.status === 'REMOVIDA_PELO_USUARIO_RECEBEDOR' || live.status === 'REMOVIDA_PELO_PSP')
          ) {
            await admin
              .from('pix_charges')
              .update({ status: live.status })
              .eq('id', charge.id)
              .eq('status', 'ATIVA');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`[consult:${txid}] ${msg}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    hoursBack,
    checkedReceivedCount: receivedItemsAll.length,
    checkedOpenChargesCount,
    settledCount: settledSet.size,
    reconciledAlreadyPaidCount: reconciledAlreadyPaidSet.size,
    settledTxids: Array.from(settledSet),
    reconciledAlreadyPaidTxids: Array.from(reconciledAlreadyPaidSet),
    webhookHealth,
    errors,
  };
}

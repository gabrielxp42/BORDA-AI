import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqualStr } from '../_lib/crypto.js';
import { getSicrediCharge } from '../_lib/providers/sicrediPix.js';
import type { ConsultChargeResult, PaymentGatewayRow, ReceivedPixItem } from '../_lib/providers/types.js';
import { isDirectBordaWebhookUrl } from '../_lib/reconcilePix.js';
import { settleBordaCharge, type SettleBordaInput, type SettleBordaResult } from '../_lib/settleOrder.js';
import { getSupabaseAdmin, handleApiError, readJsonBody, sendJson } from '../_lib/supabaseAdmin.js';

function isAuthorizedWebhook(req: VercelRequest): boolean {
  const expected = (process.env.PIX_WEBHOOK_SECRET || '').trim();
  if (!expected) return true;

  const headerSecret = req.headers['x-webhook-secret'];
  const qSecret = req.query.secret;
  const provided =
    (Array.isArray(headerSecret) ? headerSecret[0] : headerSecret) ||
    (Array.isArray(qSecret) ? qSecret[0] : qSecret) ||
    '';

  return Boolean(provided) && timingSafeEqualStr(provided.trim(), expected);
}

export interface WebhookProcessDeps {
  admin?: Pick<ReturnType<typeof getSupabaseAdmin>, 'from'>;
  getCharge?: (gateway: PaymentGatewayRow | null, txid: string) => Promise<ConsultChargeResult>;
  settle?: (input: SettleBordaInput) => Promise<SettleBordaResult>;
  forwardLegacy?: (items: ReceivedPixItem[]) => Promise<number>;
}

export interface WebhookProcessResult {
  processed: number;
  reconciledAlreadyPaid: number;
  forwardedLegacy: number;
  errors: Array<{ txid: string; error: string }>;
}

async function defaultForwardLegacyDirai(items: ReceivedPixItem[]): Promise<number> {
  const target = (process.env.PIX_PRIMARY_WEBHOOK_URL || '').trim();
  if (!target || isDirectBordaWebhookUrl(target) || items.length === 0) {
    return 0;
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const secret = (process.env.PIX_WEBHOOK_SECRET || '').trim();
  if (secret) {
    headers['x-webhook-secret'] = secret;
  }

  const resp = await fetch(target, {
    method: 'POST',
    headers,
    body: JSON.stringify({ pix: items }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    console.warn(`[pix/webhook] Falha best-effort ao encaminhar DIRAI* (${resp.status}): ${body.slice(0, 200)}`);
    return 0;
  }
  return items.length;
}

export async function processWebhookPixList(
  pixList: ReceivedPixItem[],
  deps: WebhookProcessDeps = {}
): Promise<WebhookProcessResult> {
  const admin = deps.admin || getSupabaseAdmin();
  const getCharge = deps.getCharge || getSicrediCharge;
  const settle = deps.settle || settleBordaCharge;
  const forwardLegacy = deps.forwardLegacy || defaultForwardLegacyDirai;

  console.log(`[pix/webhook] Recebido lote com ${pixList.length} item(ns).`);

  let processed = 0;
  let reconciledAlreadyPaid = 0;
  let forwardedLegacy = 0;
  const legacyDiraiItems: ReceivedPixItem[] = [];
  const errors: Array<{ txid: string; error: string }> = [];

  for (const item of pixList) {
    const txid = item?.txid?.trim();
    if (!txid) continue;

    if (txid.startsWith('DIRAI')) {
      legacyDiraiItems.push(item);
      continue;
    }

    try {
      const { data: charge, error: chargeErr } = await admin
        .from('pix_charges')
        .select('id, user_id, gateway_id, txid, settled_at')
        .eq('txid', txid)
        .maybeSingle();

      if (chargeErr) {
        throw new Error(`Erro ao consultar pix_charges: ${chargeErr.message}`);
      }

      if (!charge) {
        console.log(`[pix/webhook] txid=${txid} nao encontrado em pix_charges (ignorado).`);
        continue;
      }

      const { data: gateway } = charge.gateway_id
        ? await admin.from('payment_gateways').select('*').eq('id', charge.gateway_id).maybeSingle()
        : await admin
            .from('payment_gateways')
            .select('*')
            .eq('user_id', charge.user_id)
            .eq('provider', 'sicredi_pix')
            .maybeSingle();

      // Defense-in-depth: confirma diretamente com a API mTLS do Sicredi antes de baixar
      const confirmed = await getCharge((gateway as PaymentGatewayRow | null) || null, txid);
      if (!confirmed.paid) {
        console.log(`[pix/webhook] txid=${txid} ainda nao confirmado como pago no Sicredi (status=${confirmed.status}).`);
        continue;
      }

      const result = await settle({
        txid,
        e2eid: confirmed.e2eid || item.endToEndId,
        paidAt: confirmed.paidAt || item.horario,
        paidAmount: confirmed.paidAmount ?? Number(item.valor),
        payerName: confirmed.payerName || item.pagador?.nome || null,
        payerDocument: confirmed.payerDocument || item.pagador?.cpf || item.pagador?.cnpj || null,
        rawPayload: item,
      });

      if (result.reconciledAlreadyPaid) {
        reconciledAlreadyPaid++;
        console.log(`[pix/webhook] txid=${txid} conciliado sem duplicar (pedido ja baixado manualmente).`);
      } else {
        processed++;
        console.log(`[pix/webhook] txid=${txid} baixado com sucesso (alreadySettled=${result.alreadySettled}).`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[pix/webhook] Erro ao processar txid=${txid}:`, msg);
      errors.push({ txid, error: msg });
    }
  }

  if (legacyDiraiItems.length > 0) {
    try {
      forwardedLegacy = await forwardLegacy(legacyDiraiItems);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[pix/webhook] Falha nao-bloqueante ao encaminhar DIRAI*:', msg);
    }
  }

  return { processed, reconciledAlreadyPaid, forwardedLegacy, errors };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'borda-ai-sicredi-webhook' });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Metodo nao permitido.' });
      return;
    }

    if (!isAuthorizedWebhook(req)) {
      sendJson(res, 401, { error: 'Webhook secret invalido.' });
      return;
    }

    const body = readJsonBody<{ pix?: ReceivedPixItem[] }>(req);
    const pixList = Array.isArray(body?.pix) ? body.pix : [];

    // Probe check do Bacen/Sicredi com corpo vazio
    if (pixList.length === 0) {
      sendJson(res, 200, { ok: true, processed: 0, reconciledAlreadyPaid: 0, forwardedLegacy: 0 });
      return;
    }

    const result = await processWebhookPixList(pixList);
    if (result.errors.length > 0) {
      sendJson(res, 500, {
        ok: false,
        processed: result.processed,
        reconciledAlreadyPaid: result.reconciledAlreadyPaid,
        forwardedLegacy: result.forwardedLegacy,
        errors: result.errors,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      processed: result.processed,
      reconciledAlreadyPaid: result.reconciledAlreadyPaid,
      forwardedLegacy: result.forwardedLegacy,
    });
  } catch (err) {
    handleApiError(res, err);
  }
}

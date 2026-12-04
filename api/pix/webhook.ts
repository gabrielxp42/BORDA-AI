import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqualStr } from '../_lib/crypto.js';
import { getSicrediCharge } from '../_lib/providers/sicrediPix.js';
import type { PaymentGatewayRow, ReceivedPixItem } from '../_lib/providers/types.js';
import { settleBordaCharge } from '../_lib/settleOrder.js';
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

    // Bacen/Sicredi probe check on empty body
    if (pixList.length === 0) {
      sendJson(res, 200, { ok: true, processed: 0 });
      return;
    }

    const admin = getSupabaseAdmin();
    let processed = 0;

    for (const item of pixList) {
      if (!item?.txid) continue;

      const { data: charge } = await admin
        .from('pix_charges')
        .select('id, user_id, gateway_id, txid, settled_at')
        .eq('txid', item.txid)
        .maybeSingle();

      if (!charge) continue;

      const { data: gateway } = charge.gateway_id
        ? await admin.from('payment_gateways').select('*').eq('id', charge.gateway_id).maybeSingle()
        : await admin
            .from('payment_gateways')
            .select('*')
            .eq('user_id', charge.user_id)
            .eq('provider', 'sicredi_pix')
            .maybeSingle();

      // Defense-in-depth: confirm directly with Sicredi API via mTLS before settling
      const confirmed = await getSicrediCharge((gateway as PaymentGatewayRow | null) || null, item.txid);
      if (!confirmed.paid) continue;

      await settleBordaCharge({
        txid: item.txid,
        e2eid: confirmed.e2eid || item.endToEndId,
        paidAt: confirmed.paidAt || item.horario,
        paidAmount: confirmed.paidAmount ?? Number(item.valor),
        payerName: confirmed.payerName || item.pagador?.nome || null,
        payerDocument: confirmed.payerDocument || item.pagador?.cpf || item.pagador?.cnpj || null,
        rawPayload: item,
      });
      processed++;
    }

    sendJson(res, 200, { ok: true, processed });
  } catch (err) {
    handleApiError(res, err);
  }
}

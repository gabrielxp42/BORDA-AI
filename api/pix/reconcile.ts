import type { VercelRequest, VercelResponse } from '@vercel/node';
import { listSicrediReceivedPix } from '../_lib/providers/sicrediPix.js';
import type { PaymentGatewayRow } from '../_lib/providers/types.js';
import { settleBordaCharge } from '../_lib/settleOrder.js';
import {
  getSupabaseAdmin,
  handleApiError,
  HttpError,
  readJsonBody,
  requireAuthenticatedUser,
  sendJson,
} from '../_lib/supabaseAdmin.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method !== 'POST') {
      throw new HttpError(405, 'Metodo nao permitido.');
    }

    const user = await requireAuthenticatedUser(req);
    const admin = getSupabaseAdmin();
    const body = readJsonBody<{ hoursBack?: number }>(req);

    const hoursBack = Math.min(Math.max(Number(body.hoursBack) || 24, 1), 72);
    const fim = new Date();
    const inicio = new Date(fim.getTime() - hoursBack * 3600 * 1000);

    const { data: gateway } = await admin
      .from('payment_gateways')
      .select('*')
      .eq('user_id', user.id)
      .eq('provider', 'sicredi_pix')
      .maybeSingle();

    const received = await listSicrediReceivedPix(
      (gateway as PaymentGatewayRow | null) || null,
      inicio.toISOString(),
      fim.toISOString()
    );

    const txids = Array.from(new Set(received.map((p) => p.txid).filter((v): v is string => Boolean(v))));
    let settledCount = 0;
    const settledTxids: string[] = [];

    if (txids.length > 0) {
      const { data: openCharges } = await admin
        .from('pix_charges')
        .select('txid')
        .eq('user_id', user.id)
        .in('txid', txids)
        .is('settled_at', null);

      const openSet = new Set((openCharges || []).map((c) => c.txid));

      for (const item of received) {
        if (!item.txid || !openSet.has(item.txid)) continue;
        const result = await settleBordaCharge({
          txid: item.txid,
          e2eid: item.endToEndId,
          paidAt: item.horario,
          paidAmount: Number(item.valor),
          payerName: item.pagador?.nome || null,
          payerDocument: item.pagador?.cpf || item.pagador?.cnpj || null,
          rawPayload: item,
        });
        if (result.settled && !result.alreadySettled) {
          settledCount++;
          settledTxids.push(item.txid);
        }
      }
    }

    sendJson(res, 200, {
      ok: true,
      checkedReceivedCount: received.length,
      settledCount,
      settledTxids,
    });
  } catch (err) {
    handleApiError(res, err);
  }
}

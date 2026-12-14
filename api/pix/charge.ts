import crypto from 'crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createSicrediImmediateCharge, getSicrediCharge } from '../_lib/providers/sicrediPix.js';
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

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function generateBordaTxid(): string {
  const bytes = crypto.randomBytes(27);
  let suffix = '';
  for (let i = 0; i < 27; i++) {
    suffix += ALNUM[bytes[i] % ALNUM.length];
  }
  return `BORDA${suffix}`; // 32 chars (Bacen valid: 26..35 alphanumeric)
}

async function getBordaGateway(userId: string): Promise<PaymentGatewayRow | null> {
  const admin = getSupabaseAdmin();
  const { data } = await admin
    .from('payment_gateways')
    .select('*')
    .eq('user_id', userId)
    .eq('provider', 'sicredi_pix')
    .maybeSingle();

  return (data as PaymentGatewayRow | null) || null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const user = await requireAuthenticatedUser(req);
    const admin = getSupabaseAdmin();

    if (req.method === 'GET') {
      const txid = typeof req.query.txid === 'string' ? req.query.txid.trim() : '';
      const orderId = typeof req.query.orderId === 'string' ? req.query.orderId.trim() : '';
      const transactionId = typeof req.query.transactionId === 'string' ? req.query.transactionId.trim() : '';

      if (!txid && !orderId && !transactionId) {
        throw new HttpError(400, 'Informe txid, orderId ou transactionId.');
      }

      let query = admin.from('pix_charges').select('*').eq('user_id', user.id);
      if (txid) {
        query = query.eq('txid', txid);
      } else if (orderId) {
        query = query.or(`order_id.eq.${orderId},order_ids.cs.{${orderId}}`).order('created_at', { ascending: false }).limit(1);
      } else {
        query = query.contains('transaction_ids', [transactionId]).order('created_at', { ascending: false }).limit(1);
      }

      const { data: charge, error } = await query.maybeSingle();
      if (error) throw new HttpError(500, error.message);
      if (!charge) throw new HttpError(404, 'Cobranca Pix nao encontrada.');

      if (charge.status === 'ATIVA' || !charge.settled_at) {
        const gateway = await getBordaGateway(user.id);
        const live = await getSicrediCharge(gateway, charge.txid);
        if (live.paid) {
          await settleBordaCharge({
            txid: charge.txid,
            e2eid: live.e2eid,
            paidAt: live.paidAt,
            paidAmount: live.paidAmount,
            payerName: live.payerName,
            payerDocument: live.payerDocument,
            rawPayload: live.raw,
          });
          const { data: refreshed } = await admin.from('pix_charges').select('*').eq('id', charge.id).single();
          sendJson(res, 200, { charge: refreshed || { ...charge, status: 'CONCLUIDA' }, liveStatus: live.status });
          return;
        }
        if (live.status !== charge.status) {
          await admin.from('pix_charges').update({ status: live.status }).eq('id', charge.id);
        }
      }

      sendJson(res, 200, { charge });
      return;
    }

    if (req.method !== 'POST') {
      throw new HttpError(405, 'Metodo nao permitido.');
    }

    const body = readJsonBody<{
      orderId?: string;
      orderIds?: string[];
      transactionId?: string;
      transactionIds?: string[];
      clientId?: string;
      amount?: number;
      description?: string;
      expirationSeconds?: number;
      reuseActive?: boolean;
    }>(req);

    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new HttpError(400, 'Valor da cobranca deve ser maior que zero.');
    }

    const gateway = await getBordaGateway(user.id);
    if (gateway && !gateway.is_active) {
      throw new HttpError(400, 'Gateway Sicredi Pix esta desativado nas configuracoes.');
    }

    const pixKey = (gateway?.pix_key || process.env.SICREDI_PIX_KEY || '').trim();
    if (!pixKey) {
      throw new HttpError(400, 'Chave Pix Sicredi nao configurada em Configuracoes > Pix Automatico.');
    }

    const orderIds = Array.from(
      new Set([...(Array.isArray(body.orderIds) ? body.orderIds : []), ...(body.orderId ? [body.orderId] : [])].filter(Boolean))
    );
    const transactionIds = Array.from(
      new Set([...(Array.isArray(body.transactionIds) ? body.transactionIds : []), ...(body.transactionId ? [body.transactionId] : [])].filter(Boolean))
    );
    const primaryOrderId = body.orderId || orderIds[0] || null;

    if ((orderIds.length > 0 || transactionIds.length > 0) && body.reuseActive !== false) {
      const minExpires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const targetOrdersKey = [...orderIds].sort().join(',');
      const targetTxsKey = [...transactionIds].sort().join(',');

      const { data: existingList } = await admin
        .from('pix_charges')
        .select('*')
        .eq('user_id', user.id)
        .eq('status', 'ATIVA')
        .not('pix_copia_e_cola', 'is', null)
        .gt('expires_at', minExpires)
        .order('created_at', { ascending: false })
        .limit(20);

      const reusable = (existingList || []).find((c) => {
        if (Math.abs(Number(c.amount) - amount) >= 0.01) return false;
        const cOrders = Array.from(
          new Set([
            ...(Array.isArray(c.order_ids) ? (c.order_ids as string[]) : []),
            ...(c.order_id ? [String(c.order_id)] : []),
          ].filter(Boolean))
        ).sort().join(',');
        const cTxs = Array.from(
          new Set((Array.isArray(c.transaction_ids) ? (c.transaction_ids as string[]) : []).filter(Boolean))
        ).sort().join(',');
        return cOrders === targetOrdersKey && cTxs === targetTxsKey;
      });
      if (reusable) {
        sendJson(res, 200, { charge: reusable, reused: true });
        return;
      }
    }

    const txid = generateBordaTxid();

    const created = await createSicrediImmediateCharge(gateway, {
      txid,
      pixKey,
      amount,
      description: body.description?.trim() || 'Pagamento de pedido Guacu Bordados',
      expirationSeconds: body.expirationSeconds || 604800,
    });

    const { data: inserted, error: insertErr } = await admin
      .from('pix_charges')
      .insert({
        user_id: user.id,
        gateway_id: gateway?.id || null,
        provider: 'sicredi_pix',
        order_id: primaryOrderId,
        order_ids: orderIds,
        transaction_ids: transactionIds,
        client_id: body.clientId || null,
        txid: created.txid,
        amount: Number(amount.toFixed(2)),
        status: created.status,
        pix_copia_e_cola: created.pixCopiaECola,
        location: created.location,
        expires_at: created.expiresAt,
        raw_payload: created.raw,
      })
      .select('*')
      .single();

    if (insertErr) {
      throw new HttpError(500, `Cobranca criada no Sicredi mas falhou ao salvar no banco: ${insertErr.message}`);
    }

    sendJson(res, 200, { charge: inserted });
  } catch (err) {
    handleApiError(res, err);
  }
}

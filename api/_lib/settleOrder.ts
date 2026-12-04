import { getSupabaseAdmin } from './supabaseAdmin.js';

export interface SettleBordaInput {
  txid: string;
  e2eid?: string | null;
  paidAt?: string | null;
  paidAmount?: number | null;
  payerName?: string | null;
  payerDocument?: string | null;
  rawPayload?: unknown;
}

export interface SettleBordaResult {
  found: boolean;
  settled: boolean;
  alreadySettled: boolean;
  orderIds: string[];
}

export async function settleBordaCharge(input: SettleBordaInput): Promise<SettleBordaResult> {
  const admin = getSupabaseAdmin();

  const { data: charge, error: chargeErr } = await admin
    .from('pix_charges')
    .select('*')
    .eq('txid', input.txid)
    .maybeSingle();

  if (chargeErr) {
    throw new Error(`Erro ao buscar cobranca Pix (${input.txid}): ${chargeErr.message}`);
  }
  if (!charge) {
    return { found: false, settled: false, alreadySettled: false, orderIds: [] };
  }

  const paidAtIso = input.paidAt || charge.paid_at || new Date().toISOString();
  const e2eid = input.e2eid || charge.e2eid || null;

  await admin
    .from('pix_charges')
    .update({
      status: 'CONCLUIDA',
      e2eid,
      paid_at: paidAtIso,
      payer_name: input.payerName ?? charge.payer_name ?? null,
      payer_document: input.payerDocument ?? charge.payer_document ?? null,
      raw_payload: (input.rawPayload as Record<string, unknown> | undefined) ?? charge.raw_payload ?? null,
    })
    .eq('id', charge.id);

  const rawIds: string[] = [
    ...(Array.isArray(charge.order_ids) ? (charge.order_ids as string[]) : []),
    ...(charge.order_id ? [String(charge.order_id)] : []),
  ];
  const orderIds = Array.from(new Set(rawIds.filter(Boolean)));

  if (charge.settled_at) {
    return { found: true, settled: true, alreadySettled: true, orderIds };
  }

  if (orderIds.length > 0) {
    const { error: ordersErr } = await admin
      .from('orders')
      .update({
        payment_status: 'paid',
        payment_method: 'pix',
      })
      .eq('user_id', charge.user_id)
      .in('id', orderIds);

    if (ordersErr) {
      throw new Error(`Erro ao baixar pedidos no BORDA-AI: ${ordersErr.message}`);
    }
  }

  // Idempotent financial entry deduplicated by txid in notes
  const { data: existingTx } = await admin
    .from('financial_transactions')
    .select('id')
    .eq('user_id', charge.user_id)
    .ilike('notes', `%${input.txid}%`)
    .limit(1);

  if (!existingTx || existingTx.length === 0) {
    const amount = Number(input.paidAmount ?? charge.amount);
    const paidDate = paidAtIso.slice(0, 10);
    await admin.from('financial_transactions').insert({
      user_id: charge.user_id,
      type: 'income',
      amount,
      description: `Recebimento Pix Sicredi${orderIds.length > 1 ? ` (${orderIds.length} pedidos)` : ''}`,
      category: 'Pedidos',
      payment_method: 'pix',
      date: paidDate,
      due_date: paidDate,
      status: 'paid',
      order_id: orderIds[0] || null,
      notes: `Baixa automatica Sicredi Pix | txid: ${input.txid}${e2eid ? ` | e2eid: ${e2eid}` : ''}`,
    });
  }

  await admin
    .from('pix_charges')
    .update({ settled_at: new Date().toISOString() })
    .eq('id', charge.id)
    .is('settled_at', null);

  return { found: true, settled: true, alreadySettled: false, orderIds };
}

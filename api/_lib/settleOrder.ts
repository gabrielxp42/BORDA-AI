import { notifyBordaPaymentReceived } from './notifyWhatsApp.js';
import { cancelSicrediCharge } from './providers/sicrediPix.js';
import type { PaymentGatewayRow } from './providers/types.js';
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
  transactionIds: string[];
}

interface PaymentHistoryEntry {
  status: 'pending' | 'half_paid' | 'paid';
  amount: number;
  method: string;
  note?: string;
  timestamp: string;
}

interface OrderPaymentMetadata {
  depositAmount?: number;
  paymentMethod?: string;
  paymentNote?: string;
  paidAt?: string;
  paidByOperator?: string;
  registeredAt?: string;
  agreementId?: string;
  agreementOriginalDeposit?: number;
  agreementOriginalPaidAt?: string;
  agreementSettledAt?: string;
  history?: PaymentHistoryEntry[];
  [key: string]: unknown;
}

const METADATA_REGEX = /<!--PAYMENT_METADATA:([\s\S]*?)-->/;

const round2 = (v: number): number => Math.round((Number(v) || 0) * 100) / 100;

function parseOrderMetadata(notes?: string | null): { cleanNotes: string; metadata: OrderPaymentMetadata } {
  if (!notes) return { cleanNotes: '', metadata: {} };
  const match = notes.match(METADATA_REGEX);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object') {
        return {
          cleanNotes: notes.replace(METADATA_REGEX, '').trim(),
          metadata: parsed as OrderPaymentMetadata,
        };
      }
    } catch {
      // Fallback to raw notes
    }
  }
  return { cleanNotes: notes, metadata: {} };
}

function serializeOrderMetadata(cleanNotes: string, metadata: OrderPaymentMetadata): string {
  const clean = (cleanNotes || '').trim();
  const block = `<!--PAYMENT_METADATA:${JSON.stringify(metadata)}-->`;
  return clean ? `${clean}\n\n${block}` : block;
}

function parseJsonMeta(notes?: string | null): Record<string, unknown> {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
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
    return { found: false, settled: false, alreadySettled: false, orderIds: [], transactionIds: [] };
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

  const rawOrderIds: string[] = [
    ...(Array.isArray(charge.order_ids) ? (charge.order_ids as string[]) : []),
    ...(charge.order_id ? [String(charge.order_id)] : []),
  ];
  const orderIds = Array.from(new Set(rawOrderIds.filter(Boolean)));
  const transactionIds = Array.from(
    new Set((Array.isArray(charge.transaction_ids) ? (charge.transaction_ids as string[]) : []).filter(Boolean))
  );

  if (charge.settled_at) {
    return { found: true, settled: true, alreadySettled: true, orderIds, transactionIds };
  }

  const paidAmount = round2(Number(input.paidAmount ?? charge.amount));
  const nowIso = new Date().toISOString();
  const paidDate = paidAtIso.slice(0, 10);

  let isSignal = false;
  let isInstallmentFlow = false;
  let remainingAmount = 0;
  let inferredClientId: string | null = charge.client_id ? String(charge.client_id) : null;
  let clientPhoneFromMeta: string | null = null;
  let clientNameFromMeta: string | null = null;
  let summaryParts: string[] = [];
  const fullyPaidOrderIds: string[] = [];
  let ordersCoveredAmount = 0;

  // 1. Baixa de Encomendas (`orders`) com detecção inteligente de Sinal vs Quitação Total
  if (orderIds.length > 0) {
    const { data: orderRows, error: fetchOrdErr } = await admin
      .from('orders')
      .select('id, order_number, total_amount, payment_status, payment_method, notes, client_id')
      .eq('user_id', charge.user_id)
      .in('id', orderIds);

    if (fetchOrdErr) {
      throw new Error(`Erro ao carregar pedidos para baixa (${input.txid}): ${fetchOrdErr.message}`);
    }

    const orders = orderRows || [];
    if (orders.length > 0 && !inferredClientId && orders[0].client_id) {
      inferredClientId = String(orders[0].client_id);
    }

    if (orders.length === 1 && transactionIds.length === 0) {
      const ord = orders[0];
      const { cleanNotes, metadata } = parseOrderMetadata(ord.notes);
      const total = Number(ord.total_amount || 0);
      const existingDeposit =
        ord.payment_status === 'half_paid'
          ? (Number(metadata.depositAmount) > 0 ? Number(metadata.depositAmount) : round2(total / 2))
          : 0;
      const pending = ord.payment_status === 'paid' ? 0 : Math.max(0, round2(total - existingDeposit));
      const nextIsSignal = total > 0 && pending > 0 && paidAmount < pending - 0.01;
      const orderLabel = `#${ord.order_number || ord.id.slice(0, 6)}`;
      summaryParts.push(`Pedido ${orderLabel}`);

      if (ord.payment_status !== 'paid') {
        const nextStatus: 'half_paid' | 'paid' = nextIsSignal ? 'half_paid' : 'paid';
        const history = Array.isArray(metadata.history) ? [...metadata.history] : [];
        history.push({
          status: nextStatus,
          amount: paidAmount,
          method: 'pix',
          note: `Pix Automático Sicredi | txid: ${input.txid}`,
          timestamp: paidAtIso,
        });

        const updatedMeta: OrderPaymentMetadata = {
          ...metadata,
          paymentMethod: 'pix',
          paidByOperator: 'Pix Automático Sicredi',
          registeredAt: nowIso,
          history,
        };

        if (nextIsSignal) {
          isSignal = true;
          const newDeposit = round2(existingDeposit + paidAmount);
          updatedMeta.depositAmount = newDeposit;
          remainingAmount = Math.max(0, round2(total - newDeposit));
        } else {
          updatedMeta.paidAt = paidAtIso;
          fullyPaidOrderIds.push(ord.id);
        }

        const { error: updErr } = await admin
          .from('orders')
          .update({
            payment_status: nextStatus,
            payment_method: 'pix',
            notes: serializeOrderMetadata(cleanNotes, updatedMeta),
          })
          .eq('user_id', charge.user_id)
          .eq('id', ord.id);

        if (updErr) {
          throw new Error(`Erro ao atualizar pedido ${ord.id}: ${updErr.message}`);
        }
        ordersCoveredAmount = paidAmount;
      } else {
        fullyPaidOrderIds.push(ord.id);
      }
    } else {
      for (const ord of orders) {
        const orderLabel = `#${ord.order_number || ord.id.slice(0, 6)}`;
        summaryParts.push(`Pedido ${orderLabel}`);
        if (ord.payment_status === 'paid') {
          fullyPaidOrderIds.push(ord.id);
          continue;
        }

        const { cleanNotes, metadata } = parseOrderMetadata(ord.notes);
        const total = Number(ord.total_amount || 0);
        const existingDeposit =
          ord.payment_status === 'half_paid'
            ? (Number(metadata.depositAmount) > 0 ? Number(metadata.depositAmount) : round2(total / 2))
            : 0;
        const ordPending = Math.max(0, round2(total - existingDeposit));
        ordersCoveredAmount = round2(ordersCoveredAmount + ordPending);

        const history = Array.isArray(metadata.history) ? [...metadata.history] : [];
        history.push({
          status: 'paid',
          amount: ordPending,
          method: 'pix',
          note: `Pix Automático Sicredi | txid: ${input.txid}`,
          timestamp: paidAtIso,
        });

        const updatedMeta: OrderPaymentMetadata = {
          ...metadata,
          paymentMethod: 'pix',
          paidAt: paidAtIso,
          paidByOperator: 'Pix Automático Sicredi',
          registeredAt: nowIso,
          history,
        };

        const { error: updErr } = await admin
          .from('orders')
          .update({
            payment_status: 'paid',
            payment_method: 'pix',
            notes: serializeOrderMetadata(cleanNotes, updatedMeta),
          })
          .eq('user_id', charge.user_id)
          .eq('id', ord.id);

        if (updErr) {
          throw new Error(`Erro ao baixar pedido em lote ${ord.id}: ${updErr.message}`);
        }
        fullyPaidOrderIds.push(ord.id);
      }
    }

    // Lançamento consolidado no caixa idempotente por txid
    const txAmount = transactionIds.length === 0 ? paidAmount : Math.min(paidAmount, ordersCoveredAmount || paidAmount);
    if (txAmount > 0) {
      const { data: existingTx } = await admin
        .from('financial_transactions')
        .select('id')
        .eq('user_id', charge.user_id)
        .ilike('notes', `%${input.txid}%`)
        .limit(1);

      if (!existingTx || existingTx.length === 0) {
        const category = isSignal ? 'Sinal de Pedido' : 'Venda de Bordado';
        const desc = isSignal
          ? `Sinal/Entrada Pix Sicredi (${summaryParts.join(', ') || 'Pedido'})`
          : `Recebimento Pix Sicredi${orders.length > 1 ? ` (${orders.length} pedidos)` : ''}`;

        await admin.from('financial_transactions').insert({
          user_id: charge.user_id,
          type: 'income',
          amount: txAmount,
          description: desc,
          category,
          payment_method: 'pix',
          date: paidDate,
          due_date: paidDate,
          status: 'paid',
          order_id: orderIds[0] || null,
          notes: JSON.stringify({
            orderIds,
            paymentStatus: isSignal ? 'half_paid' : 'paid',
            txid: input.txid,
            e2eid,
            operator: 'Pix Automático Sicredi',
            registeredAt: nowIso,
          }),
        });
      }
    }
  }

  // 2. Baixa de Parcelas de Acordo / Lançamentos Avulsos (`financial_transactions`)
  if (transactionIds.length > 0) {
    const { data: txRows, error: txErr } = await admin
      .from('financial_transactions')
      .select('id, user_id, type, amount, description, category, payment_method, date, due_date, status, notes, order_id')
      .eq('user_id', charge.user_id)
      .in('id', transactionIds);

    if (txErr) {
      throw new Error(`Erro ao carregar parcelas/lancamentos (${input.txid}): ${txErr.message}`);
    }

    const agreementIdsToCheck = new Set<string>();
    const rows = txRows || [];

    for (const tx of rows) {
      if (tx.description) summaryParts.push(String(tx.description));
      const meta = parseJsonMeta(tx.notes);
      if (typeof meta.clientId === 'string' && !inferredClientId) inferredClientId = meta.clientId;
      if (typeof meta.clientPhone === 'string' && !clientPhoneFromMeta) clientPhoneFromMeta = meta.clientPhone;
      if (typeof meta.clientName === 'string' && !clientNameFromMeta) clientNameFromMeta = meta.clientName;
      if (meta.agreementId) isInstallmentFlow = true;

      if (tx.status === 'paid') continue;

      const txVal = Number(tx.amount || 0);
      const isPartialTx =
        transactionIds.length === 1 &&
        orderIds.length === 0 &&
        txVal > 0 &&
        paidAmount < txVal - 0.01;

      if (isPartialTx) {
        const diff = round2(txVal - paidAmount);
        await admin.from('financial_transactions').insert({
          user_id: tx.user_id,
          type: tx.type,
          amount: diff,
          description: tx.description,
          category: tx.category,
          payment_method: tx.payment_method,
          date: tx.date,
          due_date: tx.due_date,
          status: 'pending',
          notes: tx.notes,
          order_id: tx.order_id,
        });
        meta.partialReceipt = true;
        remainingAmount = diff;
      }

      const updatedTxMeta = {
        ...meta,
        paidAt: paidAtIso,
        paidByOperator: 'Pix Automático Sicredi',
        txid: input.txid,
        ...(e2eid ? { e2eid } : {}),
      };

      await admin
        .from('financial_transactions')
        .update({
          amount: isPartialTx ? paidAmount : txVal,
          status: 'paid',
          date: paidDate,
          payment_method: 'pix',
          updated_at: nowIso,
          notes: JSON.stringify(updatedTxMeta),
        })
        .eq('id', tx.id)
        .eq('user_id', charge.user_id);

      if (typeof meta.agreementId === 'string' && meta.agreementId) {
        agreementIdsToCheck.add(meta.agreementId);
      }
    }

    // Se todas as parcelas do acordo foram quitadas, quita automaticamente os pedidos vinculados!
    for (const agreementId of agreementIdsToCheck) {
      const { data: openParcelCandidates } = await admin
        .from('financial_transactions')
        .select('id, notes')
        .eq('user_id', charge.user_id)
        .eq('type', 'income')
        .neq('status', 'paid')
        .ilike('notes', `%${agreementId}%`);

      const stillOpen = (openParcelCandidates || []).some((row) => {
        const m = parseJsonMeta(row.notes);
        return m.agreementId === agreementId;
      });

      if (!stillOpen) {
        const { data: linkedOrders } = await admin
          .from('orders')
          .select('id, payment_status, payment_method, notes, created_at')
          .eq('user_id', charge.user_id)
          .ilike('notes', `%${agreementId}%`);

        for (const ord of linkedOrders || []) {
          const { cleanNotes, metadata } = parseOrderMetadata(ord.notes);
          if (metadata.agreementId !== agreementId || metadata.agreementSettledAt) continue;

          const history = Array.isArray(metadata.history) ? metadata.history : [];
          const lastDeposit = [...history].reverse().find((h) => h?.status === 'half_paid');
          const origDeposit =
            metadata.agreementOriginalDeposit ??
            lastDeposit?.amount ??
            (ord.payment_status === 'in_agreement' ? metadata.depositAmount : 0) ??
            0;
          const origPaidAt =
            metadata.agreementOriginalPaidAt ??
            lastDeposit?.timestamp ??
            metadata.paidAt ??
            ord.created_at;

          const settledMeta: OrderPaymentMetadata = {
            ...metadata,
            agreementOriginalDeposit: origDeposit,
            agreementOriginalPaidAt: origPaidAt,
            agreementSettledAt: paidAtIso,
            paidAt: paidAtIso,
            paidByOperator: 'Pix Automático Sicredi',
          };

          await admin
            .from('orders')
            .update({
              payment_status: 'paid',
              payment_method: ord.payment_method || 'pix',
              notes: serializeOrderMetadata(cleanNotes, settledMeta),
            })
            .eq('id', ord.id)
            .eq('user_id', charge.user_id);

          fullyPaidOrderIds.push(ord.id);
        }
      }
    }
  }

  // 3. Cancelar cobranças ATIVA antigas do(s) pedido(s) já quitado(s) no Sicredi e no banco
  const uniquePaidOrderIds = Array.from(new Set(fullyPaidOrderIds));
  if (uniquePaidOrderIds.length > 0) {
    const { data: staleCharges } = await admin
      .from('pix_charges')
      .select('id, txid, gateway_id')
      .eq('user_id', charge.user_id)
      .eq('status', 'ATIVA')
      .neq('id', charge.id)
      .in('order_id', uniquePaidOrderIds);

    if (staleCharges && staleCharges.length > 0) {
      const gwId = charge.gateway_id || staleCharges[0].gateway_id;
      const { data: gw } = gwId
        ? await admin.from('payment_gateways').select('*').eq('id', gwId).maybeSingle()
        : await admin.from('payment_gateways').select('*').eq('user_id', charge.user_id).eq('provider', 'sicredi_pix').maybeSingle();

      for (const old of staleCharges) {
        await cancelSicrediCharge((gw as PaymentGatewayRow | null) || null, old.txid);
        await admin
          .from('pix_charges')
          .update({ status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' })
          .eq('id', old.id)
          .eq('status', 'ATIVA');
      }
    }
  }

  // 4. Marca atômica de liquidação: garante recibo + alerta Gabi estritamente 1 vez mesmo sob concorrência
  const { data: claimed } = await admin
    .from('pix_charges')
    .update({ settled_at: nowIso })
    .eq('id', charge.id)
    .is('settled_at', null)
    .select('id')
    .maybeSingle();

  if (claimed) {
    let clientName = clientNameFromMeta || input.payerName || null;
    let clientPhone = clientPhoneFromMeta;

    if (inferredClientId) {
      const { data: clientRow } = await admin
        .from('clients')
        .select('name, phone')
        .eq('id', inferredClientId)
        .maybeSingle();

      if (clientRow) {
        clientName = clientRow.name || clientName;
        clientPhone = clientRow.phone || clientPhone;
      }
    }

    const summary = Array.from(new Set(summaryParts.filter(Boolean))).join(', ') || `Cobrança ${input.txid}`;
    await notifyBordaPaymentReceived({
      userId: charge.user_id,
      clientName,
      clientPhone,
      summary,
      paidAmount,
      paidAtIso,
      isSignal,
      isInstallment: isInstallmentFlow && orderIds.length === 0,
      remainingAmount,
      payerName: input.payerName,
      e2eid,
    });
  }

  return {
    found: true,
    settled: true,
    alreadySettled: !claimed,
    orderIds,
    transactionIds,
  };
}

import { supabase } from '@/integrations/supabase/client';
import { parseLocalDate, toLocalDateInput } from '@/utils/dateHelper';
import { buildRestoredOrderFromAgreement, parsePaymentMetadata, serializePaymentMetadata } from '@/utils/paymentHelper';

/**
 * ACORDOS DE PARCELAMENTO
 *
 * O PROBLEMA QUE ISSO RESOLVE
 * Antes, um acordo não existia como entidade: eram N linhas soltas em
 * `financial_transactions` amarradas só por um texto na descrição. Consequências:
 *
 *  1. Os pedidos incluídos continuavam `pending` em `orders`, então o "A Receber"
 *     contava o pedido original E a parcela gerada dele — o valor dobrava.
 *  2. Não dava para editar um acordo (mudar o vencimento do dia 19 para o 20).
 *  3. Não dava para agrupar, listar ou mostrar detalhes.
 *
 * A SOLUÇÃO
 * Todo acordo ganha um `agreementId`. Ele é gravado no JSON de `notes` de cada
 * parcela e também nos metadados de cada pedido coberto. Com isso conseguimos
 * agrupar, editar em bloco e — principalmente — excluir das pendências os
 * pedidos que já viraram parcela.
 */

export interface InstallmentMeta {
  agreementId?: string;
  clientId?: string;
  clientName?: string;
  clientPhone?: string;
  installmentIndex?: number;
  totalInstallments?: number;
  associatedOrders?: string;
  associatedOrderIds?: string[];
  isDownPayment?: boolean;
  partialReceipt?: boolean;
  paidAt?: string;
  notifyGabi?: boolean;
  autoRemindDue?: boolean;
  reminderTiming?: string;
  notifyClientOnDue?: boolean;
  notifyOwnerOnDue?: boolean;
  reminded_dates?: string[];
}

export interface InstallmentRow {
  id: string;
  amount: number;
  description: string;
  due_date?: string;
  date: string;
  status?: string;
  payment_method?: string;
  meta: InstallmentMeta;
}

export interface Agreement {
  agreementId: string;
  clientName: string;
  clientPhone?: string;
  clientId?: string;
  associatedOrders: string;
  associatedOrderIds: string[];
  installments: InstallmentRow[];
  total: number;
  paidTotal: number;
  pendingTotal: number;
  paidCount: number;
  totalCount: number;
  /** Próxima parcela em aberto, ordenada por vencimento. */
  nextDue?: InstallmentRow;
  isSettled: boolean;
}

export const AGREEMENT_CATEGORY = 'Parcela de Acordo';

/** Lê o JSON de notes sem estourar em dado malformado. */
export function parseInstallmentMeta(notes?: string | null): InstallmentMeta {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

/** Identificador estável de acordo. */
export function newAgreementId(): string {
  const rand = Math.random().toString(36).slice(2, 10).toUpperCase();
  return `ACD-${Date.now().toString(36).toUpperCase()}-${rand}`;
}

/** True se a transação é uma parcela de acordo. */
export function isInstallment(t: { category?: string; notes?: string | null }): boolean {
  if (t.category === AGREEMENT_CATEGORY) return true;
  return !!parseInstallmentMeta(t.notes).agreementId;
}

/**
 * Agrupa transações soltas nos acordos que elas representam.
 * Aceita tanto linhas novas (com agreementId) quanto as antigas, que caem num
 * agrupamento por cliente + pedidos associados.
 */
export function groupIntoAgreements(transactions: any[]): Agreement[] {
  const mapa = new Map<string, Agreement>();

  transactions
    .filter(t => t.type === 'income' && isInstallment(t))
    .forEach(t => {
      const meta = parseInstallmentMeta(t.notes);
      if (meta.isDownPayment) return; // sinal não é parcela

      const chave = meta.agreementId
        || `legado:${meta.clientName || 'sem-cliente'}:${meta.associatedOrders || ''}`;

      if (!mapa.has(chave)) {
        mapa.set(chave, {
          agreementId: chave,
          clientName: meta.clientName || 'Cliente',
          clientPhone: meta.clientPhone,
          clientId: meta.clientId,
          associatedOrders: meta.associatedOrders || '',
          associatedOrderIds: meta.associatedOrderIds || [],
          installments: [],
          total: 0,
          paidTotal: 0,
          pendingTotal: 0,
          paidCount: 0,
          totalCount: 0,
          isSettled: false,
        });
      }

      const acordo = mapa.get(chave)!;
      const valor = Number(t.amount || 0);
      const quitada = t.status === 'paid';

      acordo.installments.push({
        id: t.id,
        amount: valor,
        description: t.description || '',
        due_date: t.due_date,
        date: t.date,
        status: t.status,
        payment_method: t.payment_method,
        meta,
      });

      acordo.total += valor;
      if (!meta.partialReceipt) acordo.totalCount += 1;
      if (quitada) {
        acordo.paidTotal += valor;
        if (!meta.partialReceipt) acordo.paidCount += 1;
      } else {
        acordo.pendingTotal += valor;
      }

      if (!acordo.associatedOrderIds.length && meta.associatedOrderIds?.length) {
        acordo.associatedOrderIds = meta.associatedOrderIds;
      }
    });

  return Array.from(mapa.values()).map(a => {
    a.installments.sort((x, y) => (x.meta.installmentIndex || 0) - (y.meta.installmentIndex || 0));
    a.nextDue = a.installments
      .filter(i => i.status !== 'paid')
      .sort((x, y) => {
        const dx = parseLocalDate(x.due_date)?.getTime() ?? Infinity;
        const dy = parseLocalDate(y.due_date)?.getTime() ?? Infinity;
        return dx - dy;
      })[0];
    a.isSettled = a.pendingTotal <= 0.009;
    return a;
  }).sort((a, b) => {
    const da = parseLocalDate(a.nextDue?.due_date)?.getTime() ?? Infinity;
    const db = parseLocalDate(b.nextDue?.due_date)?.getTime() ?? Infinity;
    return da - db;
  });
}

/**
 * IDs dos pedidos já cobertos por algum acordo em aberto.
 * A página de faturas usa isso para não listar o pedido E a parcela dele.
 */
export function ordersCoveredByAgreements(transactions: any[]): Set<string> {
  const cobertos = new Set<string>();
  groupIntoAgreements(transactions).forEach(a => {
    a.associatedOrderIds.forEach(id => cobertos.add(id));
  });
  return cobertos;
}

export function agreementStatusForOrder(
  order: { id: string; notes?: string | null },
  agreements: Agreement[],
): boolean | undefined {
  const { metadata } = parsePaymentMetadata(order.notes);
  const references = agreements.filter(a => a.agreementId === metadata.agreementId || a.associatedOrderIds.includes(order.id));
  return references.length ? references.some(a => !a.isSettled) : undefined;
}

/** Reagenda o vencimento de uma parcela. */
export async function updateInstallmentDueDate(id: string, novaData: string): Promise<void> {
  const { error } = await supabase
    .from('financial_transactions')
    .update({ due_date: novaData, date: novaData })
    .eq('id', id);
  if (error) throw error;
}

/** Altera o valor de uma parcela. */
export async function updateInstallmentAmount(id: string, valor: number): Promise<void> {
  const { error } = await supabase
    .from('financial_transactions')
    .update({ amount: valor })
    .eq('id', id);
  if (error) throw error;
}

export async function settleInstallment(
  id: string,
  opts?: { paidAt?: string; method?: string; operator?: string; amount?: number; withDiscount?: boolean },
): Promise<void> {
  const paidAt = opts?.paidAt || new Date().toISOString();
  const { error } = await supabase.rpc('settle_installment', {
    p_id: id,
    p_amount: opts?.amount ?? null,
    p_date: toLocalDateInput(paidAt),
    p_paid_at: paidAt,
    p_method: opts?.method ?? null,
    p_operator: opts?.operator ?? null,
    p_with_discount: opts?.withDiscount ?? false,
  });
  if (error) throw error;
}

type DbClient = Pick<typeof supabase, 'from'>;

/** Restaura pedidos vinculados a um acordo de volta para pending/half_paid. */
export async function restoreOrdersFromAgreementWithClient(
  client: DbClient,
  agreementId?: string,
  orderIds: string[] = []
): Promise<number> {
  const uniqueOrderIds = Array.from(new Set(orderIds.filter(Boolean)));
  const candidates = new Map<string, { id: string; payment_status?: string | null; notes?: string | null }>();

  if (uniqueOrderIds.length > 0) {
    const { data: byIdRows, error: byIdErr } = await client
      .from('orders')
      .select('id, payment_status, notes')
      .in('id', uniqueOrderIds);
    if (byIdErr) throw byIdErr;
    for (const row of byIdRows || []) {
      candidates.set(row.id, row);
    }
  }

  if (agreementId && agreementId.trim()) {
    const { data: byNoteRows, error: byNoteErr } = await client
      .from('orders')
      .select('id, payment_status, notes')
      .ilike('notes', `%${agreementId.trim()}%`);
    if (byNoteErr) throw byNoteErr;
    for (const row of byNoteRows || []) {
      candidates.set(row.id, row);
    }
  }

  let restored = 0;
  for (const ord of candidates.values()) {
    if (ord.payment_status === 'paid') continue;
    const { metadata, cleanNotes } = parsePaymentMetadata(ord.notes);
    const hasLegacyTag = /\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo/i.test(cleanNotes);
    const matchesAgreement =
      ord.payment_status === 'in_agreement' ||
      Boolean(metadata.agreementId) ||
      hasLegacyTag;

    if (!matchesAgreement) continue;

    const restoredPayload = buildRestoredOrderFromAgreement(ord);
    const { error: updErr } = await client
      .from('orders')
      .update({
        payment_status: restoredPayload.payment_status,
        notes: restoredPayload.notes,
      })
      .eq('id', ord.id);
    if (updErr) throw updErr;
    restored++;
  }

  return restored;
}

export async function restoreOrdersFromAgreement(
  agreementId?: string,
  orderIds: string[] = []
): Promise<number> {
  return restoreOrdersFromAgreementWithClient(supabase, agreementId, orderIds);
}

/** Libera manualmente um pedido preso em acordo órfão de volta para Pendente/Sinal. */
export async function releaseOrderFromAgreementWithClient(
  client: DbClient,
  orderId: string
): Promise<boolean> {
  const { data: ord, error: fetchErr } = await client
    .from('orders')
    .select('id, payment_status, notes')
    .eq('id', orderId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!ord || ord.payment_status === 'paid') return false;

  const restoredPayload = buildRestoredOrderFromAgreement(ord);
  const { error: updErr } = await client
    .from('orders')
    .update({
      payment_status: restoredPayload.payment_status,
      notes: restoredPayload.notes,
    })
    .eq('id', ord.id);
  if (updErr) throw updErr;
  return true;
}

export async function releaseOrderFromAgreement(orderId: string): Promise<boolean> {
  return releaseOrderFromAgreementWithClient(supabase, orderId);
}

/** Remove um acordo inteiro (todas as parcelas em aberto) e restaura pedidos. */
export async function deleteAgreementWithClient(
  client: DbClient,
  agreementId: string,
  ids: string[] = []
): Promise<{ restoredOrders: number }> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (!uniqueIds.length && !agreementId?.trim()) {
    return { restoredOrders: 0 };
  }

  const txMap = new Map<string, { id: string; status?: string | null; order_id?: string | null; notes?: string | null }>();

  if (uniqueIds.length > 0) {
    const { data: byIds, error: byIdsErr } = await client
      .from('financial_transactions')
      .select('id, status, order_id, notes')
      .in('id', uniqueIds);
    if (byIdsErr) throw byIdsErr;
    for (const row of byIds || []) {
      txMap.set(row.id, row);
    }
  }

  if (agreementId && agreementId.trim()) {
    const { data: byAgr, error: byAgrErr } = await client
      .from('financial_transactions')
      .select('id, status, order_id, notes')
      .ilike('notes', `%${agreementId.trim()}%`);
    if (byAgrErr) throw byAgrErr;
    for (const row of byAgr || []) {
      txMap.set(row.id, row);
    }
  }

  const txs = Array.from(txMap.values());
  if (txs.some((t) => t.status === 'paid')) {
    throw new Error(
      'Não é possível cancelar um acordo que já possui parcela paga. Estorne/ajuste as parcelas pagas primeiro.'
    );
  }

  const associatedOrderIds = new Set<string>();
  for (const t of txs) {
    if (t.order_id) associatedOrderIds.add(String(t.order_id));
    const meta = parseInstallmentMeta(t.notes);
    if (Array.isArray(meta.associatedOrderIds)) {
      meta.associatedOrderIds.forEach((id) => {
        if (id) associatedOrderIds.add(String(id));
      });
    }
  }

  const idsToDelete = txs.map((t) => t.id);
  if (idsToDelete.length > 0) {
    const { error: delErr } = await client
      .from('financial_transactions')
      .delete()
      .in('id', idsToDelete);
    if (delErr) throw delErr;
  } else if (agreementId && agreementId.trim()) {
    const { error: delErr } = await client
      .from('financial_transactions')
      .delete()
      .ilike('notes', `%${agreementId.trim()}%`);
    if (delErr) throw delErr;
  }

  const restoredOrders = await restoreOrdersFromAgreementWithClient(
    client,
    agreementId,
    Array.from(associatedOrderIds)
  );

  return { restoredOrders };
}

export async function deleteAgreement(
  agreementId: string,
  ids: string[] = []
): Promise<{ restoredOrders: number }> {
  return deleteAgreementWithClient(supabase, agreementId, ids);
}

/** Exclui uma parcela/lançamento e restaura pedidos se era a última parcela do acordo. */
export async function deleteInstallmentTransactionWithClient(
  client: DbClient,
  txId: string
): Promise<{ restoredOrders: number }> {
  const { data: tx, error: fetchErr } = await client
    .from('financial_transactions')
    .select('id, order_id, category, notes')
    .eq('id', txId)
    .maybeSingle();
  if (fetchErr) throw fetchErr;

  const meta = parseInstallmentMeta(tx?.notes);
  const agreementId = meta.agreementId?.trim() || undefined;
  const assocIds = Array.from(
    new Set(
      [
        ...(Array.isArray(meta.associatedOrderIds) ? meta.associatedOrderIds : []),
        ...(tx?.order_id ? [String(tx.order_id)] : []),
      ].filter(Boolean)
    )
  );

  const { error: delErr } = await client
    .from('financial_transactions')
    .delete()
    .eq('id', txId);
  if (delErr) throw delErr;

  let restoredOrders = 0;
  if (agreementId) {
    const { data: remaining, error: remErr } = await client
      .from('financial_transactions')
      .select('id')
      .ilike('notes', `%${agreementId}%`)
      .limit(1);
    if (remErr) throw remErr;

    if (!remaining || remaining.length === 0) {
      restoredOrders = await restoreOrdersFromAgreementWithClient(client, agreementId, assocIds);
    }
  } else if (
    assocIds.length > 0 &&
    (tx?.category === AGREEMENT_CATEGORY ||
      tx?.category === 'Acordo' ||
      /\[ACORDO/i.test(tx?.notes || ''))
  ) {
    restoredOrders = await restoreOrdersFromAgreementWithClient(client, undefined, assocIds);
  }

  return { restoredOrders };
}

export async function deleteInstallmentTransaction(
  txId: string
): Promise<{ restoredOrders: number }> {
  return deleteInstallmentTransactionWithClient(supabase, txId);
}

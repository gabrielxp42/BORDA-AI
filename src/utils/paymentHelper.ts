import { format } from 'date-fns';

export interface PaymentHistoryEntry {
  status: 'pending' | 'half_paid' | 'paid';
  amount: number;
  method: string;
  note?: string;
  timestamp: string;
}

export interface PaymentMetadata {
  depositAmount?: number;
  paymentMethod?: string;
  paymentNote?: string;
  paidAt?: string;
  /** Quem deu a baixa no sistema (perfil ativo no momento do registro). */
  paidByOperator?: string;
  /** Quando a baixa foi registrada no sistema — pode diferir de paidAt. */
  registeredAt?: string;
  isQuickEntry?: boolean;
  isPrivate?: boolean;
  attachmentUrls?: string[];
  history?: PaymentHistoryEntry[];
  /** Momento em que o pedido entrou na fila "Entregue" — base do arquivamento automático. */
  deliveredAt?: string;
  /** Acordo de parcelamento que cobre este pedido. Enquanto existir, o pedido
   *  não deve ser cobrado separadamente — quem representa a dívida é a parcela. */
  agreementId?: string;
  agreementCreatedAt?: string;
  agreementOriginalDeposit?: number;
  agreementOriginalPaidAt?: string;
  agreementSettledAt?: string;
  /** Abatimento concedido na quitação à vista. */
  discountAmount?: number;
}

export interface OrderPaymentRecord {
  id: string;
  payment_status?: string | null;
  total_amount?: number | string | null;
  notes?: string | null;
}

export function isOrderInAgreement(order: Pick<OrderPaymentRecord, 'notes' | 'payment_status'>): boolean {
  if (order.payment_status === 'in_agreement') return true;
  if (order.payment_status === 'paid') return false;
  const { metadata, cleanNotes } = parsePaymentMetadata(order.notes);
  return (Boolean(metadata.agreementId) && !metadata.agreementSettledAt)
    || /\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo/i.test(cleanNotes);
}

export function buildRestoredOrderFromAgreement(
  order: Pick<OrderPaymentRecord, 'notes' | 'payment_status'>
): { payment_status: 'half_paid' | 'pending'; notes: string } {
  const { cleanNotes, metadata } = parsePaymentMetadata(order.notes);
  const cleanedText = cleanNotes
    .replace(/\[ACORDO COMERCIAL[^\]]*\]/gi, '')
    .replace(/\[ACORDO_ATIVO[^\]]*\]/gi, '')
    .replace(/Vinculado ao Acordo[^\n]*/gi, '')
    .trim();

  const {
    agreementId: _agreementId,
    agreementCreatedAt: _agreementCreatedAt,
    agreementOriginalDeposit,
    agreementOriginalPaidAt: _agreementOriginalPaidAt,
    agreementSettledAt: _agreementSettledAt,
    ...restMeta
  } = metadata;

  const currentDeposit = Number(restMeta.depositAmount || 0);
  const origDeposit = Number(agreementOriginalDeposit || 0);
  if (origDeposit > 0 && currentDeposit <= 0) {
    restMeta.depositAmount = origDeposit;
  }

  const effectiveDeposit = Number(restMeta.depositAmount || 0);
  const payment_status: 'half_paid' | 'pending' = effectiveDeposit > 0 ? 'half_paid' : 'pending';

  return {
    payment_status,
    notes: serializePaymentMetadata(cleanedText, restMeta),
  };
}

export function outstandingOrderAmount(order: OrderPaymentRecord): number {
  const total = Number(order.total_amount || 0);
  if (order.payment_status === 'paid' || isOrderInAgreement(order)) return 0;
  if (order.payment_status !== 'half_paid') return total;
  const { metadata } = parsePaymentMetadata(order.notes);
  return Math.max(0, total - (metadata.depositAmount ?? total / 2));
}

export function getOrderCashReceipts(
  order: OrderPaymentRecord & { created_at: string; payment_method?: string | null },
  hasAgreementTransactions = false,
): { amount: number; date: string; method?: string; isDeposit?: boolean }[] {
  const { metadata, cleanNotes } = parsePaymentMetadata(order.notes);
  const total = Number(order.total_amount || 0);
  const method = order.payment_method || metadata.paymentMethod;
  const date = metadata.paidAt || order.created_at;
  const lastDeposit = [...(metadata.history || [])].reverse().find(entry => entry.status === 'half_paid');

  if (hasAgreementTransactions || metadata.agreementId || order.payment_status === 'in_agreement'
      || /\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo/i.test(cleanNotes)) {
    // Older settlements reused depositAmount and paidAt to distribute money from the agreement.
    const originalDeposit = metadata.agreementOriginalDeposit ?? lastDeposit?.amount
      ?? (order.payment_status === 'in_agreement' ? metadata.depositAmount : 0) ?? 0;
    return originalDeposit > 0 ? [{
      amount: originalDeposit,
      date: metadata.agreementOriginalPaidAt || lastDeposit?.timestamp || metadata.paidAt || order.created_at,
      method: lastDeposit?.method || metadata.paymentMethod || method,
      isDeposit: true,
    }] : [];
  }

  if (order.payment_status === 'half_paid') {
    return [{ amount: metadata.depositAmount ?? total / 2, date, method, isDeposit: true }];
  }
  if (order.payment_status !== 'paid') return [];
  const received = getOrderReceivedValue(order, metadata);
  const deposit = metadata.depositAmount ?? 0;
  if (deposit > 0 && deposit <= received && lastDeposit) {
    return [
      { amount: deposit, date: lastDeposit.timestamp, method: lastDeposit.method, isDeposit: true },
      ...(deposit < received ? [{ amount: Math.round((received - deposit) * 100) / 100, date, method }] : []),
    ];
  }
  return [{ amount: received, date, method }];
}

const METADATA_REGEX = /<!--PAYMENT_METADATA:([\s\S]*?)-->/;

/**
 * Parses payment metadata from the notes string.
 */
export function parsePaymentMetadata(notes: string | null | undefined): {
  cleanNotes: string;
  metadata: PaymentMetadata;
} {
  if (!notes) {
    return { cleanNotes: '', metadata: {} };
  }

  const match = notes.match(METADATA_REGEX);
  if (match) {
    try {
      const metadata = JSON.parse(match[1]) as PaymentMetadata;
      const cleanNotes = notes.replace(METADATA_REGEX, '').trim();
      return { cleanNotes, metadata };
    } catch (e) {
      console.error("Error parsing payment metadata:", e);
    }
  }

  return { cleanNotes: notes, metadata: {} };
}

/**
 * Serializes metadata back into the notes string using an HTML comment.
 */
export function serializePaymentMetadata(
  cleanNotes: string | null | undefined,
  metadata: PaymentMetadata
): string {
  const noteStr = (cleanNotes || '').trim();
  const metaStr = `<!--PAYMENT_METADATA:${JSON.stringify(metadata)}-->`;
  return noteStr ? `${noteStr}\n\n${metaStr}` : metaStr;
}

/**
 * Helper to generate initial metadata or update existing metadata.
 */
export function updatePaymentMetadata(
  existingMetadata: PaymentMetadata,
  newStatus: 'pending' | 'half_paid' | 'paid',
  totalAmount: number,
  method: string,
  customDeposit?: number,
  paymentNote?: string
): PaymentMetadata {
  const history = [...(existingMetadata.history || [])];
  
  // Calculate amount paid in this transition
  let amount = 0;
  if (newStatus === 'paid') {
    amount = totalAmount - (existingMetadata.depositAmount || 0);
  } else if (newStatus === 'half_paid') {
    amount = customDeposit !== undefined ? customDeposit : totalAmount / 2;
  }

  history.push({
    status: newStatus,
    amount,
    method,
    note: paymentNote,
    timestamp: new Date().toISOString()
  });

  const updated: PaymentMetadata = {
    ...existingMetadata,
    paymentMethod: method,
    paymentNote: paymentNote !== undefined ? paymentNote : existingMetadata.paymentNote,
    history
  };

  if (newStatus === 'half_paid') {
    updated.depositAmount = customDeposit !== undefined ? customDeposit : totalAmount / 2;
  } else if (newStatus === 'paid') {
    updated.paidAt = new Date().toISOString();
  } else if (newStatus === 'pending') {
    updated.depositAmount = 0;
    updated.paidAt = undefined;
    updated.paymentNote = undefined;
  }

  return updated;
}

/**
 * Formata nomes amigáveis para os métodos de pagamento.
 */
export function formatPaymentMethodName(method?: string): string {
  if (!method) return '';
  const m = method.toLowerCase();
  if (m === 'pix') return 'PIX';
  if (m === 'credit_card' || m === 'cartao' || m === 'cartão') return 'Cartão';
  if (m === 'cash' || m === 'dinheiro') return 'Dinheiro';
  if (m === 'transfer' || m === 'transferencia' || m === 'transferência') return 'Transferência';
  if (m === 'check' || m === 'cheque') return 'Cheque';
  return method;
}

/**
 * Retorna os detalhes formatados de pagamento para os cards de pedidos em toda a aplicação.
 */
export function formatOrderPaymentBadgeDetails(
  paymentStatus: string | undefined,
  totalAmount: number,
  notes: string | null | undefined,
  paymentMethodDb?: string,
  canViewPrices: boolean = true
): {
  status: 'pending' | 'half_paid' | 'paid' | 'in_agreement';
  shortLabel: string;
  badgeSubtext: string;
  fullLabel: string;
  methodLabel: string;
  paymentNote?: string;
  paidDateStr?: string;
  depositVal?: number;
  remainingVal?: number;
} {
  const { metadata } = parsePaymentMetadata(notes);
  const method = paymentMethodDb || metadata.paymentMethod || '';
  const methodLabel = formatPaymentMethodName(method);
  const paymentNote = metadata.paymentNote || '';

  if (isOrderInAgreement({ payment_status: paymentStatus, notes })) {
    return { status: 'in_agreement', shortLabel: 'Em acordo', fullLabel: 'Em acordo', badgeSubtext: '', methodLabel };
  }

  const paidDateStr = metadata.paidAt
    ? format(new Date(metadata.paidAt), "dd/MM 'às' HH:mm")
    : null;

  if (paymentStatus === 'paid') {
    const methodSuffix = methodLabel ? ` • ${methodLabel}` : '';
    const noteSuffix = paymentNote ? ` ("${paymentNote}")` : '';
    return {
      status: 'paid',
      shortLabel: '✓ Pago 100%',
      badgeSubtext: paidDateStr ? `Pago em ${paidDateStr}${noteSuffix}` : noteSuffix,
      fullLabel: `✓ Pago 100%${methodSuffix}${paidDateStr ? ` (${paidDateStr})` : ''}${noteSuffix}`,
      methodLabel,
      paymentNote,
      paidDateStr: paidDateStr || undefined
    };
  }

  if (paymentStatus === 'half_paid') {
    const depositVal = metadata.depositAmount || totalAmount / 2;
    const remainingVal = Math.max(0, totalAmount - depositVal);
    const methodSuffix = methodLabel ? ` • ${methodLabel}` : '';
    const noteSuffix = paymentNote ? ` ("${paymentNote}")` : '';
    const depositFormatted = canViewPrices ? `R$ ${depositVal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'R$ ***';
    const remainingFormatted = canViewPrices ? `R$ ${remainingVal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'R$ ***';

    const isExactFifty = Math.abs(depositVal - totalAmount / 2) < 0.05;
    const labelTitle = isExactFifty ? '🟡 Sinal (50%)' : `🟡 Sinal (${depositFormatted})`;

    return {
      status: 'half_paid',
      shortLabel: labelTitle,
      badgeSubtext: `Entrada ${depositFormatted} (Falta ${remainingFormatted})${noteSuffix}`,
      fullLabel: `${labelTitle}${methodSuffix} • Resta ${remainingFormatted}${noteSuffix}`,
      methodLabel,
      paymentNote,
      depositVal: canViewPrices ? depositVal : 0,
      remainingVal: canViewPrices ? remainingVal : 0
    };
  }

  return {
    status: 'pending',
    shortLabel: '⏳ Aguardando',
    badgeSubtext: 'Pendente de pagamento',
    fullLabel: '⏳ Aguardando Pagamento',
    methodLabel: '',
    paymentNote: ''
  };
}

export interface DueDateAlertInfo {
  isOverdue: boolean;
  isToday: boolean;
  isUrgent: boolean;
  daysDiff: number;
  formattedDate: string;
  label: string;
  badgeClass: string;
}

/**
 * Retorna status e alerta do prazo de entrega de um pedido.
 */
export function getDueDateAlertInfo(dueDate?: string, status?: string): DueDateAlertInfo | null {
  if (!dueDate) return null;

  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [year, month, day] = dueDate.split('-').map(Number);
    const due = new Date(year, month - 1, day);
    due.setHours(0, 0, 0, 0);

    const diffMs = due.getTime() - today.getTime();
    const daysDiff = Math.round(diffMs / (1000 * 60 * 60 * 24));
    
    const formattedDate = format(due, 'dd/MM/yyyy');
    const st = (status || '').toLowerCase();
    const isFinished = st === 'concluido' || st === 'completed' || st === 'entregue' || st === 'delivered' || st === 'pronto' || st === 'cancelado';

    if (isFinished) {
      return {
        isOverdue: false,
        isToday: false,
        isUrgent: false,
        daysDiff,
        formattedDate,
        label: `Entrega: ${formattedDate}`,
        badgeClass: 'bg-slate-500/10 text-slate-400 border-slate-500/20'
      };
    }

    if (daysDiff < 0) {
      const daysLate = Math.abs(daysDiff);
      return {
        isOverdue: true,
        isToday: false,
        isUrgent: true,
        daysDiff,
        formattedDate,
        label: `🚨 ATRASADO (${daysLate}d atrás - ${formattedDate})`,
        badgeClass: 'bg-rose-500/20 text-rose-500 dark:text-rose-400 border-rose-500/40 animate-pulse font-black'
      };
    }

    if (daysDiff === 0) {
      return {
        isOverdue: false,
        isToday: true,
        isUrgent: true,
        daysDiff,
        formattedDate,
        label: `⏰ VENCE HOJE (${formattedDate})`,
        badgeClass: 'bg-amber-500/20 text-amber-600 dark:text-amber-400 border-amber-500/40 animate-pulse font-black'
      };
    }

    if (daysDiff <= 2) {
      return {
        isOverdue: false,
        isToday: false,
        isUrgent: true,
        daysDiff,
        formattedDate,
        label: `⏳ Entrega em ${daysDiff}d (${formattedDate})`,
        badgeClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30 font-bold'
      };
    }

    return {
      isOverdue: false,
      isToday: false,
      isUrgent: false,
      daysDiff,
      formattedDate,
      label: `📅 Entrega: ${formattedDate}`,
      badgeClass: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20 font-bold'
    };
  } catch (err) {
    return null;
  }
}

/**
 * Verifica se uma transação financeira veio/representa um pedido já existente.
 */
export function isOrderLinkedTx(t: any, orderIdsSet?: Set<string>): boolean {
  if (!t) return false;

  // Extrai todos os IDs de pedidos potencialmente vinculados a esta transação
  const linkedIds: string[] = [];
  if (t.order_id) linkedIds.push(t.order_id);

  if (t.notes) {
    try {
      let meta: any = null;
      if (typeof t.notes === 'string' && t.notes.includes('{')) {
        meta = JSON.parse(t.notes);
      } else if (typeof t.notes === 'object') {
        meta = t.notes;
      }

      if (meta) {
        if (Array.isArray(meta.associatedOrderIds)) linkedIds.push(...meta.associatedOrderIds);
        if (Array.isArray(meta.orderIds)) linkedIds.push(...meta.orderIds);
        if (meta.orderId) linkedIds.push(meta.orderId);
      }
    } catch (e) {}
  }

  // Se a transação não está vinculada a nenhum pedido, ela é uma Entrada Futura / Receita Direta avulsa
  if (linkedIds.length === 0) return false;

  // Se orderIdsSet for fornecido, só considera vinculada se ALGUM dos pedidos vinculados JÁ estiver no conjunto de pedidos pagos exibidos
  if (orderIdsSet) {
    return linkedIds.some(id => orderIdsSet.has(id));
  }

  return true;
}


/** Dinheiro nao tem fracao de centavo; subtracao de float gera lixo. */
const arredondaCentavos = (v: number): number => Math.round(v * 100) / 100;

/** Formato minimo de pedido aceito pelos calculos de valor abaixo. */
export interface PedidoValoravel {
  total_amount?: number | string | null;
  payment_status?: string | null;
  notes?: string | null;
}

/**
 * Desconto a vista concedido na baixa deste pedido (0 quando nao houve).
 *
 * O desconto era gravado em metadata.discountAmount mas nunca lido de volta:
 * o faturamento somava `total_amount` cheio e o caixa mostrava mais dinheiro
 * do que realmente entrou. Foi o que o usuario relatou — quitou com R$ 130 de
 * desconto e "o valor que entrou nao entrou o valor com desconto".
 */
export function getDiscountAmount(order: PedidoValoravel, metadata?: PaymentMetadata): number {
  const meta = metadata ?? parsePaymentMetadata(order?.notes).metadata;
  const valor = Number(meta?.discountAmount || 0);
  return Number.isFinite(valor) && valor > 0 ? valor : 0;
}

/** Valor do pedido ja descontado: o que ele de fato vale depois do abatimento. */
export function getOrderNetValue(order: PedidoValoravel, metadata?: PaymentMetadata): number {
  const total = Number(order?.total_amount || 0);
  if (!Number.isFinite(total)) return 0;
  return arredondaCentavos(Math.max(0, total - getDiscountAmount(order, metadata)));
}

/**
 * Quanto ja entrou em caixa por este pedido.
 * - pago       -> total menos o desconto concedido;
 * - sinal      -> o sinal registrado (metade do total como ultimo recurso);
 * - pendente   -> zero.
 */
export function getOrderReceivedValue(order: PedidoValoravel, metadata?: PaymentMetadata): number {
  const meta = metadata ?? parsePaymentMetadata(order?.notes).metadata;
  const total = Number(order?.total_amount || 0);
  if (!Number.isFinite(total)) return 0;

  if (order?.payment_status === 'half_paid') {
    const sinal = Number(meta?.depositAmount);
    return Number.isFinite(sinal) && sinal > 0 ? sinal : total * 0.5;
  }
  if (order?.payment_status === 'paid') {
    return arredondaCentavos(Math.max(0, total - getDiscountAmount(order, meta)));
  }
  return 0;
}

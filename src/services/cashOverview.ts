import { isInstallment, ordersCoveredByAgreements } from '@/services/installmentService';
import { getOrderCashReceipts, isOrderLinkedTx, outstandingOrderAmount, type OrderPaymentRecord } from '@/utils/paymentHelper';

type CashOrder = OrderPaymentRecord & { created_at: string; payment_method?: string | null };

interface CashTransaction {
  type: string;
  status?: string | null;
  amount?: number | string | null;
  order_id?: string | null;
  category?: string;
  notes?: string | null;
  date: string;
  created_at: string;
}

export function buildCashOverview(orders: CashOrder[], transactions: CashTransaction[]) {
  const covered = ordersCoveredByAgreements(transactions);
  const orderIds = new Set(orders.map(order => order.id));
  const receipts = orders.flatMap(order => getOrderCashReceipts(order, covered.has(order.id)));
  const openOrders = orders.filter(order => !covered.has(order.id) && outstandingOrderAmount(order) > 0);
  const pendingTransactions: CashTransaction[] = [];

  for (const tx of transactions) {
    if (tx.type !== 'income' || (!isInstallment(tx) && isOrderLinkedTx(tx, orderIds))) continue;
    if (!tx.status || tx.status === 'paid') {
      receipts.push({ amount: Number(tx.amount || 0), date: tx.date || tx.created_at });
    } else if (tx.status === 'pending') {
      pendingTransactions.push(tx);
    }
  }

  const openAmount = openOrders.reduce((sum, order) => sum + outstandingOrderAmount(order), 0)
    + pendingTransactions.reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
  return { receipts, openOrders, pendingTransactions, openAmount };
}

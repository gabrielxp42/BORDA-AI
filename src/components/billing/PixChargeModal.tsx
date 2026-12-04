import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { QRCodeCanvas } from 'qrcode.react';
import {
  X,
  Copy,
  CheckCircle2,
  RefreshCw,
  QrCode,
  Send,
  Clock,
  AlertCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  createPixCharge,
  getPixChargeStatus,
  type PixChargeRecord,
} from '@/services/pixGatewayService';
import { sendEvolutionText } from '@/services/whatsappService';
import { getStoredTemplates, formatEmbroideryTemplate } from '@/services/whatsappTemplatesService';

interface PixChargeModalProps {
  isOpen: boolean;
  onClose: () => void;
  orderId?: string;
  orderIds?: string[];
  transactionId?: string;
  transactionIds?: string[];
  clientId?: string;
  customerName?: string;
  customerPhone?: string;
  amount: number;
  description: string;
  allowSignalChoice?: boolean;
  onPaid?: (charge: PixChargeRecord) => void;
}

export const PixChargeModal: React.FC<PixChargeModalProps> = ({
  isOpen,
  onClose,
  orderId,
  orderIds,
  transactionId,
  transactionIds,
  clientId,
  customerName,
  customerPhone,
  amount,
  description,
  allowSignalChoice = false,
  onPaid,
}) => {
  const [charge, setCharge] = useState<PixChargeRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phone, setPhone] = useState(customerPhone || '');
  const [sendingWhatsApp, setSendingWhatsApp] = useState(false);
  const [chargeMode, setChargeMode] = useState<'full' | 'half'>('full');
  const qrWrapperRef = useRef<HTMLDivElement | null>(null);
  const paidHandledRef = useRef(false);

  const effectiveAmount =
    allowSignalChoice && chargeMode === 'half' && amount > 1
      ? Math.round((amount / 2) * 100) / 100
      : amount;

  useEffect(() => {
    setPhone(customerPhone || '');
    if (isOpen) setChargeMode('full');
  }, [customerPhone, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setCharge(null);
      setError(null);
      paidHandledRef.current = false;
      return;
    }

    let cancelled = false;
    const generate = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await createPixCharge({
          orderId,
          orderIds,
          transactionId,
          transactionIds,
          clientId,
          amount: effectiveAmount,
          description:
            allowSignalChoice && chargeMode === 'half' ? `Sinal 50% - ${description}` : description,
          expirationSeconds: 604800,
        });
        if (!cancelled) {
          setCharge(res.charge);
        }
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message || 'Erro ao gerar QR Code Pix no Sicredi.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    generate();
    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    orderId,
    JSON.stringify(orderIds || []),
    transactionId,
    JSON.stringify(transactionIds || []),
    clientId,
    effectiveAmount,
    description,
    allowSignalChoice,
    chargeMode,
  ]);

  const checkStatusNow = async (silent = false) => {
    if (!charge?.txid) return;
    if (!silent) setChecking(true);
    try {
      const res = await getPixChargeStatus(charge.txid);
      setCharge(res.charge);
      if (res.charge.status === 'CONCLUIDA' && !paidHandledRef.current) {
        paidHandledRef.current = true;
        const win = window as any;
        if (!win.__bordaNotifiedPixTxids) win.__bordaNotifiedPixTxids = new Set<string>();
        win.__bordaNotifiedPixTxids.add(res.charge.txid);
        toast.success('Pagamento Pix confirmado e pedido baixado automaticamente!');
        window.dispatchEvent(new CustomEvent('borda_orders_changed'));
        onPaid?.(res.charge);
      }
    } catch (err: any) {
      if (!silent) toast.error(err?.message || 'Erro ao consultar status do Pix.');
    } finally {
      if (!silent) setChecking(false);
    }
  };

  useEffect(() => {
    if (!isOpen || !charge?.txid || charge.status === 'CONCLUIDA') return;
    const interval = window.setInterval(() => {
      checkStatusNow(true);
    }, 5000);
    return () => window.clearInterval(interval);
  }, [isOpen, charge?.txid, charge?.status]);

  if (!isOpen) return null;

  const isPaid = charge?.status === 'CONCLUIDA';
  const brcode = charge?.pix_copia_e_cola || '';

  const handleCopy = () => {
    if (!brcode) return;
    navigator.clipboard.writeText(brcode);
    toast.success('Pix Copia e Cola copiado!');
  };

  const handleSendWhatsApp = async () => {
    if (!phone.trim()) {
      toast.error('Informe o WhatsApp do cliente para enviar o Pix.');
      return;
    }
    if (!brcode) return;

    setSendingWhatsApp(true);
    try {
      const tpl = getStoredTemplates().find((t) => t.id === 'tpl_pix_automatico');
      const caption = tpl
        ? formatEmbroideryTemplate(tpl.templateText, {
            nome_cliente: customerName || 'Cliente',
            nome_matriz: description,
            numero_pedido: orderId ? orderId.slice(0, 6) : 'Avulso',
            valor_total: `R$ ${Number(effectiveAmount).toFixed(2)}`,
          })
        : `Olá${customerName ? `, *${customerName}*` : ''}! 👋\n\n` +
          `Segue o *Pix Automático (Sicredi)* referente a:\n` +
          `📌 ${description}\n` +
          `💵 *Valor:* *R$ ${Number(effectiveAmount).toFixed(2)}*\n\n` +
          `👇 Copie o *Pix Copia e Cola* da mensagem abaixo e cole no app do seu banco. A baixa é automática! ✅`;

      await sendEvolutionText(phone.trim(), caption);
      await new Promise((r) => setTimeout(r, 500));
      await sendEvolutionText(phone.trim(), brcode, { raw: true });
      toast.success('Pix Copia e Cola enviado no WhatsApp do cliente!');
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao enviar Pix via WhatsApp.');
    } finally {
      setSendingWhatsApp(false);
    }
  };

  const modalContent = (
    <div className="fixed inset-0 z-[999999999] flex items-end sm:items-center justify-center bg-black/85 backdrop-blur-md p-0 sm:p-4 animate-in fade-in duration-200">
      <div className="bg-[#0f0f16] border border-white/15 w-full max-w-md max-h-[92dvh] overflow-y-auto custom-scrollbar rounded-t-3xl sm:rounded-3xl shadow-2xl">
        {/* Header */}
        <div className="p-5 border-b border-white/10 flex items-center justify-between bg-gradient-to-r from-emerald-900/30 via-teal-900/20 to-purple-900/20">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-2xl bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center">
              <QrCode className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <h3 className="text-white font-black text-base">Pix Automático Sicredi</h3>
              <p className="text-zinc-400 text-xs truncate max-w-[240px]">{description}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-zinc-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-5">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-zinc-300">
              <RefreshCw className="h-8 w-8 animate-spin text-emerald-400" />
              <p className="text-xs font-bold">Gerando cobrança imediata no Sicredi...</p>
            </div>
          ) : error ? (
            <div className="p-4 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-rose-200 text-xs space-y-2">
              <div className="flex items-center gap-2 font-black">
                <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" />
                Falha ao gerar cobrança Pix
              </div>
              <p className="leading-relaxed text-rose-200/90">{error}</p>
            </div>
          ) : isPaid ? (
            <div className="py-8 px-4 rounded-3xl bg-emerald-500/15 border border-emerald-500/30 text-center space-y-3 animate-in zoom-in-95">
              <CheckCircle2 className="h-14 w-14 text-emerald-400 mx-auto" />
              <h4 className="text-lg font-black text-white">Pagamento Confirmado!</h4>
              <p className="text-xs text-emerald-200">
                Valor de <strong>R$ {Number(charge?.amount || amount).toFixed(2)}</strong> recebido e baixado automaticamente no sistema.
              </p>
              {charge?.payer_name && (
                <p className="text-[11px] text-zinc-300">Pagador: {charge.payer_name}</p>
              )}
              {charge?.e2eid && (
                <p className="text-[10px] font-mono text-zinc-400 break-all">E2E: {charge.e2eid}</p>
              )}
            </div>
          ) : (
            <>
              {allowSignalChoice && amount > 1 && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setChargeMode('full')}
                    className={`px-3 py-2 rounded-xl text-[11px] font-black border transition-all cursor-pointer ${
                      chargeMode === 'full'
                        ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                        : 'bg-white/5 border-white/10 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Total 100% (R$ {Number(amount).toFixed(2)})
                  </button>
                  <button
                    type="button"
                    onClick={() => setChargeMode('half')}
                    className={`px-3 py-2 rounded-xl text-[11px] font-black border transition-all cursor-pointer ${
                      chargeMode === 'half'
                        ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                        : 'bg-white/5 border-white/10 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Sinal 50% (R$ {(Math.round((amount / 2) * 100) / 100).toFixed(2)})
                  </button>
                </div>
              )}

              <div className="flex items-center justify-between px-4 py-3 rounded-2xl bg-white/5 border border-white/10">
                <span className="text-xs font-bold text-zinc-400">Valor a Receber</span>
                <span className="text-xl font-black text-emerald-400">R$ {Number(effectiveAmount).toFixed(2)}</span>
              </div>

              {brcode && (
                <div className="flex flex-col items-center gap-3">
                  <div ref={qrWrapperRef} className="bg-white p-4 rounded-2xl shadow-xl">
                    <QRCodeCanvas value={brcode} size={210} level="M" includeMargin={false} />
                  </div>
                  <div className="flex items-center gap-2 text-[11px] font-bold text-amber-300 bg-amber-500/10 border border-amber-500/20 px-3 py-1.5 rounded-full">
                    <Clock className="h-3.5 w-3.5 animate-pulse" />
                    Aguardando pagamento (verificação automática a cada 5s)
                  </div>
                  {charge?.expires_at && (
                    <span className="text-[11px] font-semibold text-zinc-400">
                      Válido até {new Date(charge.expires_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                  )}
                </div>
              )}

              {brcode && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-black uppercase tracking-wider text-zinc-400">
                      Pix Copia e Cola
                    </label>
                    <button
                      type="button"
                      onClick={handleCopy}
                      className="text-[11px] font-black text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="h-3.5 w-3.5" /> Copiar Código
                    </button>
                  </div>
                  <textarea
                    readOnly
                    rows={3}
                    value={brcode}
                    className="w-full bg-black/50 border border-white/10 rounded-xl p-3 text-[11px] font-mono text-zinc-300 resize-none outline-none"
                  />
                </div>
              )}

              <div className="space-y-2 border-t border-white/10 pt-4">
                <label className="text-[10px] font-black uppercase tracking-wider text-zinc-400 block">
                  Enviar Pix Copia e Cola no WhatsApp
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="5519999999999"
                    className="flex-1 bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={handleSendWhatsApp}
                    disabled={sendingWhatsApp || !brcode}
                    className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 text-white text-xs font-black flex items-center gap-1.5 hover:brightness-110 disabled:opacity-50 cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {sendingWhatsApp ? 'Enviando...' : 'Enviar'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-white/10 bg-white/[0.02] flex items-center justify-between gap-3">
          {!isPaid && charge?.txid ? (
            <button
              type="button"
              onClick={() => checkStatusNow(false)}
              disabled={checking}
              className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-zinc-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
              {checking ? 'Verificando...' : 'Verificar Pagamento Agora'}
            </button>
          ) : (
            <span className="text-[11px] font-mono text-zinc-500">{charge?.txid || ''}</span>
          )}

          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-bold text-white cursor-pointer"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );

  return ReactDOM.createPortal(modalContent, document.body);
};

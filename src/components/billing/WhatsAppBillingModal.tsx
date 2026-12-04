import React, { useState, useEffect } from 'react';
import { X, Send, MessageCircle, ExternalLink, CheckCircle2, FileText, QrCode } from 'lucide-react';
import { PixChargeModal } from '@/components/billing/PixChargeModal';
import { isPixGatewayActive, sendAutoPixViaEvolution } from '@/services/pixGatewayService';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { toast } from 'sonner';
import { sendEvolutionText, sendEvolutionMedia, getWhatsAppWebLink, handleWhatsAppDispatchError } from '@/services/whatsappService';
import { getStoredTemplates, formatEmbroideryTemplate } from '@/services/whatsappTemplatesService';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import { useAuth } from '@/contexts/AuthContext';
import { useProfile } from '@/contexts/ProfileContext';
import { formatCurrency } from '@/utils/currencyFormatter';
import { outstandingOrderAmount, isOrderInAgreement } from '@/utils/paymentHelper';
import { generateOrderPDFBase64, generateClientStatementPDFBase64 } from '@/services/pdfGenerator';
import { useBackgroundTasks } from '@/hooks/useBackgroundTasks';

interface WhatsAppBillingModalProps {
  isOpen: boolean;
  onClose: () => void;
  clientData: {
    id: string;
    name: string;
    phone?: string;
    totalAmount: number;
    orderCount: number;
    orders: any[];
  } | null;
}

export const WhatsAppBillingModal: React.FC<WhatsAppBillingModalProps> = ({ isOpen, onClose, clientData }) => {
  const { profile } = useAuth();
  const { permissions } = useProfile();
  const { settings } = useCompanySettings();
  const addTask = useBackgroundTasks(state => state.addTask);
  const updateTask = useBackgroundTasks(state => state.updateTask);
  const updateStep = useBackgroundTasks(state => state.updateStep);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [message, setMessage] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [sendSuccess, setSendSuccess] = useState(false);
  const [attachPDF, setAttachPDF] = useState(true);
  const [isPixModalOpen, setIsPixModalOpen] = useState(false);
  const [pixGatewayReady, setPixGatewayReady] = useState(false);
  const [includeAutoPix, setIncludeAutoPix] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    isPixGatewayActive()
      .then((ready) => {
        setPixGatewayReady(ready);
        setIncludeAutoPix(ready);
      })
      .catch(() => {
        setPixGatewayReady(false);
        setIncludeAutoPix(false);
      });
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && clientData) {
      setPhoneNumber(clientData.phone || '');
      setIsSending(false);
      setSendSuccess(false);
      setAttachPDF(true);

      const currentMonth = format(new Date(), 'MMMM', { locale: ptBR });
      const formattedTotal = formatCurrency(clientData.totalAmount, permissions?.canSeeFinancials ?? true);

      const gabiTemplates = getStoredTemplates();
      const billingTpl = gabiTemplates.find(t => t.id === 'tpl_cobranca_pix');
      const gabiContext = {
        nome_cliente: clientData.name,
        numero_pedido: `${clientData.orderCount} pedido(s)`,
        nome_matriz: `Fechamento ${currentMonth}`,
        valor_total: formattedTotal,
        valor_entrada: formattedTotal,
        chave_pix: settings.pixKey || 'Consulte a chave na oficina',
        nome_oficina: settings.systemName,
      };

      const defaultMessage = billingTpl
        ? formatEmbroideryTemplate(billingTpl.templateText, gabiContext)
        : `Olá ${clientData.name}!\n\nAqui é da *${settings.systemName}*.\nSegue o seu fechamento de bordados referente a *${currentMonth}*:\n\n👕 Total de Pedidos: ${clientData.orderCount}\n💰 *Valor Total: ${formattedTotal}*\n\n🔑 PIX: *${settings.pixKey || 'Consulte a chave na oficina'}*\n\nQualquer dúvida, estamos à disposição!`;

      setMessage(defaultMessage);
    }
  }, [isOpen, clientData, settings, permissions]);

  if (!isOpen || !clientData) return null;

  const currentMonth = format(new Date(), 'MMMM', { locale: ptBR });
  const formattedTotal = formatCurrency(clientData.totalAmount, permissions?.canSeeFinancials ?? true);
  const isEvolutionConnected = profile?.whatsapp_status === 'connected';

  const handleSendEvolution = () => {
    if (!phoneNumber || !phoneNumber.trim()) {
      toast.error("Por favor, informe um número de WhatsApp válido.");
      return;
    }

    const targetPhone = phoneNumber.trim();
    const isPdfAttached = attachPDF;
    const shouldSendAutoPix = pixGatewayReady && includeAutoPix && Number(clientData.totalAmount) > 0;
    const msgText = shouldSendAutoPix
      ? `${message.trim()}\n\n⚡ *Pix Automático (baixa imediata):* copie o código *Pix Copia e Cola* da mensagem abaixo e cole no app do seu banco.`
      : message;
    const cData = clientData;
    const realOrderIds = (cData.orders || [])
      .filter((o: any) => !o.isManualTx && !isOrderInAgreement(o))
      .map((o: any) => o.id)
      .filter(Boolean);
    const manualTxIds = (cData.orders || [])
      .filter((o: any) => Boolean(o.isManualTx))
      .map((o: any) => o.id)
      .filter(Boolean);

    setIsSending(true);
    onClose();
    toast.info(`⚡ Enviando cobrança de ${cData.name} em segundo plano...`);

    setTimeout(async () => {
      const baseSteps = [
        { id: 'prep', label: 'Preparando Dados da Cobrança', status: 'completed' }
      ];
      if (isPdfAttached) {
        baseSteps.push({ id: 'pdf', label: 'Gerando PDF da Ficha', status: 'loading' });
      }
      baseSteps.push({ id: 'send', label: 'Conectando Evolution API', status: isPdfAttached ? 'pending' : 'loading' });
      if (shouldSendAutoPix) {
        baseSteps.push({ id: 'pix', label: 'Gerar e Enviar Pix Sicredi', status: 'pending' });
      }
      baseSteps.push({ id: 'done', label: 'Entrega no WhatsApp', status: 'pending' });

      const taskId = addTask({
        title: `Cobrança de Faturas (${cData.name})`,
        description: `Enviando resumo financeiro para ${cData.name}...`,
        status: 'processing',
        progress: 30,
        steps: baseSteps as any
      });

      const toastId = toast.loading(`Enviando cobrança para ${cData.name}...`);
      try {
        updateTask(taskId, { progress: 60, status: 'sending' });

        if (isPdfAttached) {
          let pdfBase64 = '';

          if (cData.orders && cData.orders.length > 0) {
            const statementOrders = cData.orders.map((o: any) => {
              const total = Number(o.total_amount || 0);
              const pending = o.isManualTx ? total : outstandingOrderAmount({ ...o, total_amount: total });
              return {
                id: o.id,
                orderNumber: o.order_number,
                createdAt: o.created_at,
                dueDate: o.due_date,
                totalAmount: total,
                paymentStatus: o.payment_status,
                pendingAmount: pending
              };
            });

            pdfBase64 = await generateClientStatementPDFBase64({
              clientName: cData.name,
              clientPhone: cData.phone,
              orders: statementOrders,
              grandPending: cData.totalAmount,
              companyName: settings.systemName,
              companyColor: settings.primaryColor,
              pixKey: settings.pixKey ?? undefined,
              workingHours: settings.workingHours ?? undefined
            });
          } else {
            const latestOrder = cData.orders?.[0];
            if (!latestOrder) throw new Error("Nenhum pedido encontrado para gerar PDF.");
            
            pdfBase64 = await generateOrderPDFBase64({
              id: latestOrder.id,
              orderNumber: latestOrder.order_number,
              createdAt: latestOrder.created_at,
              clientName: cData.name,
              paymentStatus: 'pending',
              totalAmount: latestOrder.total_amount,
              items: latestOrder.items || [],
              companyName: settings.systemName,
            });
          }

          updateStep(taskId, 'pdf', 'completed');
          updateStep(taskId, 'send', 'loading');

          await sendEvolutionMedia({
            phone: targetPhone,
            message: msgText,
            mediaUrl: `data:application/pdf;base64,${pdfBase64}`,
            mediaType: 'document',
            mediaName: `Fechamento_Pedidos_${cData.name.replace(/\s+/g, '_')}.pdf`
          });
        } else {
          updateStep(taskId, 'send', 'completed');
          updateStep(taskId, 'done', 'loading');
          await sendEvolutionText(targetPhone, msgText);
        }

        updateStep(taskId, 'send', 'completed');
        if (shouldSendAutoPix) {
          updateStep(taskId, 'pix', 'loading');
          updateTask(taskId, { progress: 85 });
          await sendAutoPixViaEvolution({
            orderId: realOrderIds.length === 1 && manualTxIds.length === 0 ? realOrderIds[0] : undefined,
            orderIds: realOrderIds,
            transactionId: manualTxIds.length === 1 && realOrderIds.length === 0 ? manualTxIds[0] : undefined,
            transactionIds: manualTxIds,
            clientId: cData.id,
            customerName: cData.name,
            phone: targetPhone,
            amount: Number(cData.totalAmount),
            description: `Fechamento ${cData.orderCount} pedido(s) - ${cData.name}`,
            skipIntro: true,
          });
          updateStep(taskId, 'pix', 'completed');
        }
        updateStep(taskId, 'done', 'completed');
        updateTask(taskId, {
          progress: 100,
          status: 'completed',
          description: `Cobrança entregue com sucesso para ${cData.name}!`
        });

        toast.success(`⚡ Cobrança enviada com sucesso para ${cData.name}!`, { id: toastId });
      } catch (err: any) {
        console.warn("Falha no disparo via API:", err);
        updateTask(taskId, {
          status: 'error',
          progress: 100,
          error: err.message || 'Falha no envio direto'
        });
        handleWhatsAppDispatchError(err, targetPhone, msgText, toastId);
      } finally {
        setIsSending(false);
      }
    }, 500);
  };

  const handleOpenWebWhatsApp = () => {
    if (!phoneNumber) {
      toast.error("Por favor, informe um número de WhatsApp válido.");
      return;
    }
    const webUrl = getWhatsAppWebLink(phoneNumber, message);
    window.open(webUrl, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="fixed inset-0 z-[99999999] flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-md p-0 sm:p-4 animate-in fade-in duration-200">
      <div className="bg-[#0f0f13] border border-white/10 w-full max-w-md max-h-[90dvh] overflow-y-auto custom-scrollbar rounded-t-3xl sm:rounded-3xl shadow-2xl shadow-black relative">
        
        {/* Header */}
        <div className="p-5 border-b border-white/10 flex items-center justify-between bg-gradient-to-r from-emerald-900/20 via-teal-900/20 to-purple-900/20">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-2xl bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center">
              <MessageCircle className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-white font-black text-base">Cobrar via WhatsApp</h2>
                {isEvolutionConnected ? (
                  <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    Evolution API
                  </span>
                ) : (
                  <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                    Link Web
                  </span>
                )}
              </div>
              <p className="text-zinc-400 text-xs">Enviar extrato de fechamento de bordados</p>
            </div>
          </div>
          <button 
            onClick={onClose}
            className="p-2 text-zinc-500 hover:text-white hover:bg-white/5 rounded-xl transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4">
          <div className="space-y-2">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400 block">Número do Cliente (WhatsApp)</label>
            <input 
              type="text" 
              placeholder="Ex: 5511999999999"
              value={phoneNumber}
              onChange={e => setPhoneNumber(e.target.value)}
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm text-zinc-200 focus:border-emerald-500/50 outline-none"
            />
          </div>

          <div 
            onClick={() => setAttachPDF(!attachPDF)}
            className={`flex items-center justify-between p-3.5 rounded-2xl border cursor-pointer select-none transition-all ${
              attachPDF 
                ? 'bg-emerald-500/15 border-emerald-500/40 text-white shadow-md' 
                : 'bg-white/5 border-white/10 text-zinc-400 hover:bg-white/10'
            }`}
          >
            <div className="flex items-center gap-3">
              <div className={`h-8 w-8 rounded-xl flex items-center justify-center shrink-0 ${
                attachPDF ? 'bg-emerald-500 text-black font-black' : 'bg-zinc-800 text-zinc-400'
              }`}>
                <FileText className="h-4 w-4" />
              </div>
              <span className="text-xs font-bold text-white">Anexar Ficha do Pedido em PDF</span>
            </div>

            {/* Chave de Alternância iOS Switch */}
            <div className={`w-11 h-6 rounded-full p-0.5 transition-colors duration-300 shrink-0 flex items-center ${
              attachPDF ? 'bg-emerald-500' : 'bg-zinc-800 border border-white/10'
            }`}>
              <div className={`w-5 h-5 rounded-full bg-white shadow-md transform transition-transform duration-300 ${
                attachPDF ? 'translate-x-5' : 'translate-x-0'
              }`} />
            </div>
          </div>

          {pixGatewayReady && Number(clientData.totalAmount) > 0 && (
            <div
              onClick={() => setIncludeAutoPix(!includeAutoPix)}
              className={`flex items-center justify-between p-3.5 rounded-2xl border cursor-pointer select-none transition-all ${
                includeAutoPix
                  ? 'bg-teal-500/15 border-teal-500/40 text-white shadow-md'
                  : 'bg-white/5 border-white/10 text-zinc-400 hover:bg-white/10'
              }`}
            >
              <div className="flex items-center gap-3">
                <div className={`h-8 w-8 rounded-xl flex items-center justify-center shrink-0 ${
                  includeAutoPix ? 'bg-teal-500 text-black font-black' : 'bg-zinc-800 text-zinc-400'
                }`}>
                  <QrCode className="h-4 w-4" />
                </div>
                <div>
                  <span className="text-xs font-bold text-white block">Enviar Cobrança Pix Automática (Sicredi)</span>
                  <span className="text-[10px] text-zinc-400">Envia Pix Copia e Cola com baixa automática</span>
                </div>
              </div>

              <div className={`w-11 h-6 rounded-full p-0.5 transition-colors duration-300 shrink-0 flex items-center ${
                includeAutoPix ? 'bg-teal-500' : 'bg-zinc-800 border border-white/10'
              }`}>
                <div className={`w-5 h-5 rounded-full bg-white shadow-md transform transition-transform duration-300 ${
                  includeAutoPix ? 'translate-x-5' : 'translate-x-0'
                }`} />
              </div>
            </div>
          )}

          <div className="space-y-2">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400 block">Mensagem de Cobrança</label>
            <textarea 
              rows={8}
              value={message}
              onChange={e => setMessage(e.target.value)}
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm text-zinc-200 focus:border-emerald-500/50 outline-none resize-none custom-scrollbar"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-white/10 bg-white/5 flex flex-wrap items-center justify-between gap-2">
          <button 
            onClick={handleOpenWebWhatsApp}
            className="w-full sm:w-auto flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl text-xs font-bold text-zinc-300 hover:text-white bg-white/5 hover:bg-white/10 transition-all border border-white/10 cursor-pointer"
          >
            <ExternalLink className="h-4 w-4 text-emerald-400" /> Web WhatsApp
          </button>

          {clientData && Number(clientData.totalAmount) > 0 && (
            <button
              type="button"
              onClick={() => setIsPixModalOpen(true)}
              className="w-full sm:w-auto flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl text-xs font-black text-teal-200 bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/30 transition-all cursor-pointer"
            >
              <QrCode className="h-4 w-4 text-teal-400" /> Gerar Pix Sicredi
            </button>
          )}
          
          <button 
            onClick={handleSendEvolution}
            disabled={isSending || sendSuccess}
            className={`w-full sm:w-auto flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-white text-xs font-black tracking-wider uppercase transition-all shadow-lg ${
              sendSuccess 
                ? 'bg-emerald-500 shadow-emerald-500/20' 
                : 'bg-gradient-to-r from-emerald-600 to-teal-500 hover:brightness-110 shadow-emerald-500/20 active:scale-95'
            }`}
          >
            {isSending ? (
              'ENVIANDO...'
            ) : sendSuccess ? (
              <>
                <CheckCircle2 className="h-4 w-4" /> ENVIADO!
              </>
            ) : (
              <>
                <Send className="h-4 w-4" /> ENVIAR DIRETO
              </>
            )}
          </button>
        </div>

        {clientData && (() => {
          const modalOrderIds = (clientData.orders || [])
            .filter((o: any) => !o.isManualTx && !isOrderInAgreement(o))
            .map((o: any) => o.id)
            .filter(Boolean);
          const modalTxIds = (clientData.orders || [])
            .filter((o: any) => Boolean(o.isManualTx))
            .map((o: any) => o.id)
            .filter(Boolean);
          return (
            <PixChargeModal
              isOpen={isPixModalOpen}
              onClose={() => setIsPixModalOpen(false)}
              orderId={modalOrderIds.length === 1 && modalTxIds.length === 0 ? modalOrderIds[0] : undefined}
              orderIds={modalOrderIds}
              transactionId={modalTxIds.length === 1 && modalOrderIds.length === 0 ? modalTxIds[0] : undefined}
              transactionIds={modalTxIds}
              clientId={clientData.id}
              customerName={clientData.name}
              customerPhone={phoneNumber}
              amount={Number(clientData.totalAmount)}
              description={`Fechamento ${clientData.orderCount} pedido(s) - ${clientData.name}`}
              onPaid={() => {
                setIsPixModalOpen(false);
                window.dispatchEvent(new CustomEvent('borda_orders_changed'));
                onClose();
              }}
            />
          );
        })()}

      </div>
    </div>
  );
};

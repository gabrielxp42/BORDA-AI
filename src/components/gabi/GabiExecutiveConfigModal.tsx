import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bell,
  Calendar,
  CheckCircle2,
  Clock,
  Crown,
  Loader2,
  MessageSquare,
  Play,
  QrCode,
  RefreshCw,
  Save,
  Search,
  Smartphone,
  Sparkles,
  TrendingUp,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';

export interface GabiExecutiveConfig {
  enabled: boolean;
  notifyOwnerOnPayment: boolean;
  autoRemindInstallments: boolean;
  attachAutoPixOnReminders: boolean;
  dailySummary: boolean;
  weeklyReport: boolean;
  monthlyReport: boolean;
  lastDailySentDate?: string;
  lastWeeklySentDate?: string;
  lastMonthlySentDate?: string;
}

interface EvolutionGroup {
  id: string;
  subject: string;
  size: number;
}

interface GabiExecutiveConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const DEFAULT_CONFIG: GabiExecutiveConfig = {
  enabled: true,
  notifyOwnerOnPayment: true,
  autoRemindInstallments: true,
  attachAutoPixOnReminders: true,
  dailySummary: true,
  weeklyReport: true,
  monthlyReport: true,
};

function isGroupValue(val: string): boolean {
  const clean = val.trim();
  if (clean.includes('@g.us')) return true;
  if (/^\d{10,}-\d{6,}$/.test(clean)) return true;
  const digits = clean.replace(/\D/g, '');
  return digits.startsWith('120363') && digits.length >= 15;
}

export const GabiExecutiveConfigModal: React.FC<GabiExecutiveConfigModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { settings, updateSettings } = useCompanySettings();
  const pc = settings.primaryColor || '#ef4444';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [runningAction, setRunningAction] = useState<string | null>(null);
  const [loadingGroups, setLoadingGroups] = useState(false);

  const [ownerPhone, setOwnerPhone] = useState(settings.ownerPhone || '');
  const [targetMode, setTargetMode] = useState<'number' | 'group'>(
    isGroupValue(settings.ownerPhone || '') ? 'group' : 'number'
  );
  const [config, setConfig] = useState<GabiExecutiveConfig>(DEFAULT_CONFIG);
  const [hasWhatsAppInstance, setHasWhatsAppInstance] = useState(false);
  const [hasActivePixGateway, setHasActivePixGateway] = useState(false);
  const [groups, setGroups] = useState<EvolutionGroup[]>([]);
  const [groupFilter, setGroupFilter] = useState('');
  const [dirty, setDirty] = useState(false);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw new Error('Sessão expirada. Faça login novamente.');
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  }, []);

  const fetchExecutiveConfig = useCallback(async () => {
    setLoading(true);
    try {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/gabi/executive', { method: 'GET', headers });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Erro ao carregar configurações da Gabi.');
      const loadedPhone = data.ownerPhone || settings.ownerPhone || '';
      setOwnerPhone(loadedPhone);
      setTargetMode(isGroupValue(loadedPhone) ? 'group' : 'number');
      setConfig({ ...DEFAULT_CONFIG, ...(data.config || {}) });
      setHasWhatsAppInstance(Boolean(data.hasWhatsAppInstance));
      setHasActivePixGateway(Boolean(data.hasActivePixGateway));
      setDirty(false);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao carregar Gabi Executiva.');
    } finally {
      setLoading(false);
    }
  }, [getAuthHeaders, settings.ownerPhone]);

  useEffect(() => {
    if (isOpen) {
      fetchExecutiveConfig();
    }
  }, [isOpen, fetchExecutiveConfig]);

  const handleSave = async (silent = false): Promise<boolean> => {
    setSaving(true);
    try {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/gabi/executive', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'save_config',
          ownerPhone: ownerPhone.trim(),
          config,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Erro ao salvar configurações.');

      const normalizedSaved = data.ownerPhone ?? ownerPhone.trim();
      setOwnerPhone(normalizedSaved);
      if (data.config) setConfig({ ...DEFAULT_CONFIG, ...data.config });
      setDirty(false);

      // Mantém CompanySettingsContext sincronizado na UI
      updateSettings({ ownerPhone: normalizedSaved }).catch(() => {});

      if (!silent) {
        toast.success('✅ Configurações da Gabi Executiva salvas!');
      }
      return true;
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao salvar configurações.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleFetchGroups = async () => {
    setLoadingGroups(true);
    try {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/gabi/executive', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'list_groups' }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Não foi possível buscar grupos do WhatsApp.');
      const list = Array.isArray(data.groups) ? (data.groups as EvolutionGroup[]) : [];
      setGroups(list);
      if (list.length === 0) {
        toast.info('Nenhum grupo encontrado nesta instância do WhatsApp.');
      } else {
        toast.success(`👥 ${list.length} grupo(s) encontrado(s)! Selecione um abaixo.`);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao buscar grupos.');
    } finally {
      setLoadingGroups(false);
    }
  };

  const handleTriggerAction = async (
    action: 'run_daily' | 'run_weekly' | 'run_monthly' | 'run_reminders',
    label: string
  ) => {
    if (!ownerPhone.trim() && action !== 'run_reminders') {
      toast.error('Informe primeiro o número do patrão ou o ID do grupo WhatsApp.');
      return;
    }

    if (dirty) {
      const ok = await handleSave(true);
      if (!ok) return;
    }

    setRunningAction(action);
    const toastId = toast.loading(`🤖 Gabi executando: ${label}...`);
    try {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/gabi/executive', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || `Falha ao executar ${label}.`);

      if (action === 'run_reminders') {
        const sentCount = Number(data.sent || 0);
        const checkedCount = Number(data.checked || 0);
        toast.success(
          sentCount > 0
            ? `✅ Gabi enviou ${sentCount} cobrança(s) de parcela (de ${checkedCount} verificada(s))!`
            : `✅ Verificação concluída (${checkedCount} parcelas em aberto; nenhuma elegível para disparo agora).`,
          { id: toastId }
        );
      } else {
        toast.success(`✅ ${label} enviado no WhatsApp com sucesso!`, { id: toastId });
      }
    } catch (err: any) {
      toast.error(err?.message || `Erro ao executar ${label}.`, { id: toastId });
    } finally {
      setRunningAction(null);
    }
  };

  const toggleKey = (key: keyof GabiExecutiveConfig) => {
    setConfig((prev) => ({ ...prev, [key]: !prev[key] }));
    setDirty(true);
  };

  if (!isOpen) return null;

  const filteredGroups = groups.filter((g) => {
    const q = groupFilter.trim().toLowerCase();
    if (!q) return true;
    return g.subject.toLowerCase().includes(q) || g.id.toLowerCase().includes(q);
  });

  const automationItems: {
    key: keyof GabiExecutiveConfig;
    title: string;
    description: string;
    icon: React.ReactNode;
    accent: string;
    badge?: string;
  }[] = [
    {
      key: 'notifyOwnerOnPayment',
      title: 'Aviso Instantâneo de Pagamentos',
      description: 'Notifica na hora no WhatsApp do patrão/grupo quando entra um Pix Automático ou baixa manual no caixa.',
      icon: <Zap className="h-4 w-4 text-emerald-400" />,
      accent: 'emerald',
      badge: 'Tempo Real',
    },
    {
      key: 'autoRemindInstallments',
      title: 'Cobrança Automática de Parcelas',
      description: 'Lembra o cliente 3 dias antes, 1 dia antes, no vencimento e cobra gentilmente em caso de atraso.',
      icon: <Bell className="h-4 w-4 text-amber-400" />,
      accent: 'amber',
      badge: '08:30 BRT',
    },
    {
      key: 'attachAutoPixOnReminders',
      title: 'Anexar Pix Copia e Cola (Sicredi) nas Parcelas',
      description: 'Gera e envia o código Pix Copia e Cola limpo junto com o lembrete para baixa automática.',
      icon: <QrCode className="h-4 w-4 text-cyan-400" />,
      accent: 'cyan',
      badge: hasActivePixGateway ? 'Sicredi Ativo' : 'Requer Sicredi',
    },
    {
      key: 'dailySummary',
      title: 'Resumo Matinal Diário ao Patrão',
      description: 'Todo dia às 08:30: caixa de ontem, parcelas vencendo hoje, próximos 3 dias, atrasados e carteira a receber.',
      icon: <Clock className="h-4 w-4 text-blue-400" />,
      accent: 'blue',
      badge: 'Diário 08:30',
    },
    {
      key: 'weeklyReport',
      title: 'Relatório Semanal de Crescimento',
      description: 'Toda segunda-feira: faturamento 7d vs semana anterior (% crescimento), pedidos, peças, ticket e Top 3 clientes.',
      icon: <TrendingUp className="h-4 w-4 text-purple-400" />,
      accent: 'purple',
      badge: 'Segundas',
    },
    {
      key: 'monthlyReport',
      title: 'Relatório Executivo Mensal',
      description: 'Dia 1º do mês: faturamento vs mês anterior (%), despesas, lucro líquido, share Pix Sicredi e Top 5 clientes.',
      icon: <Calendar className="h-4 w-4 text-pink-400" />,
      accent: 'pink',
      badge: 'Dia 1º',
    },
  ];

  const modalContent = (
    <div
      className="fixed inset-0 z-[9999999] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-2xl max-h-[92dvh] flex flex-col bg-[#0e0e17] border border-purple-500/30 rounded-t-3xl sm:rounded-3xl shadow-2xl shadow-purple-950/50 text-white overflow-hidden">
        {/* Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-white/10 bg-gradient-to-r from-purple-900/30 via-[#131324] to-amber-900/20 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="h-11 w-11 rounded-2xl flex items-center justify-center text-white shadow-lg flex-shrink-0"
              style={{ background: `linear-gradient(135deg, ${pc}, #8b5cf6)` }}
            >
              <Crown className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black tracking-tight truncate">
                  Gabi Executiva — Painel do Patrão
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  Automático 24h
                </span>
              </div>
              <p className="text-xs text-zinc-400 truncate">
                Alertas em tempo real, cobranças de parcelas e relatórios direto no WhatsApp
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-400 hover:text-white transition-colors"
            title="Fechar"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto custom-scrollbar p-5 sm:p-6 space-y-5">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-14 gap-3 text-zinc-400">
              <Loader2 className="h-7 w-7 animate-spin text-purple-400" />
              <span className="text-sm font-medium">Carregando configurações da Gabi Executiva...</span>
            </div>
          ) : (
            <>
              {/* Status Pills */}
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold border ${
                    hasWhatsAppInstance
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : 'bg-red-500/15 text-red-300 border-red-500/30'
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  {hasWhatsAppInstance ? 'WhatsApp Conectado' : 'WhatsApp Não Configurado'}
                </span>

                <span
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold border ${
                    hasActivePixGateway
                      ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                      : 'bg-zinc-800 text-zinc-400 border-white/10'
                  }`}
                >
                  <QrCode className="h-3.5 w-3.5" />
                  {hasActivePixGateway ? 'Sicredi Pix Automático Ativo' : 'Pix Automático Inativo'}
                </span>

                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold bg-purple-500/15 text-purple-300 border border-purple-500/30">
                  <Clock className="h-3.5 w-3.5" />
                  Rotina Diária: 08:30 BRT
                </span>
              </div>

              {/* Master Switch */}
              <div className="p-4 rounded-2xl bg-gradient-to-r from-purple-950/60 to-indigo-950/40 border border-purple-500/30 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-xl bg-purple-500/20 border border-purple-500/40 flex items-center justify-center text-purple-300">
                    <Sparkles className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-sm font-black text-white">Ativar Gabi Executiva</p>
                    <p className="text-xs text-zinc-400">
                      Chave geral das rotinas automáticas agendadas no servidor (mesmo com o navegador fechado)
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => toggleKey('enabled')}
                  className={`relative inline-flex h-7 w-12 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ${
                    config.enabled ? 'bg-emerald-500' : 'bg-zinc-700'
                  }`}
                  aria-label="Ativar ou desativar Gabi Executiva"
                >
                  <span
                    className={`pointer-events-none inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ${
                      config.enabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Destino: Número do Patrão OU Grupo WhatsApp */}
              <div className="p-4 rounded-2xl bg-white/[0.03] border border-white/10 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-black uppercase tracking-wider text-zinc-300 flex items-center gap-1.5">
                      <Crown className="h-3.5 w-3.5 text-amber-400" />
                      Destino dos Alertas e Relatórios
                    </h3>
                    <p className="text-[11px] text-zinc-400 mt-0.5">
                      Escolha enviar no número pessoal do patrão ou em um grupo executivo do WhatsApp.
                    </p>
                  </div>

                  <div className="inline-flex rounded-xl bg-black/50 p-1 border border-white/10">
                    <button
                      type="button"
                      onClick={() => setTargetMode('number')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all ${
                        targetMode === 'number'
                          ? 'bg-purple-600 text-white shadow'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                      Número
                    </button>
                    <button
                      type="button"
                      onClick={() => setTargetMode('group')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all ${
                        targetMode === 'group'
                          ? 'bg-purple-600 text-white shadow'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      <Users className="h-3.5 w-3.5" />
                      Grupo (@g.us)
                    </button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={ownerPhone}
                    onChange={(e) => {
                      const val = e.target.value;
                      setOwnerPhone(val);
                      setDirty(true);
                      if (isGroupValue(val)) setTargetMode('group');
                    }}
                    placeholder={
                      targetMode === 'group'
                        ? 'Ex: 120363042189543210@g.us'
                        : 'Ex: +55 19 99219-1000'
                    }
                    className="flex-1 px-4 py-2.5 rounded-xl bg-black/50 border border-white/15 focus:border-purple-500 focus:outline-none text-sm font-mono text-white placeholder:text-zinc-500"
                  />

                  {targetMode === 'group' && (
                    <button
                      type="button"
                      onClick={handleFetchGroups}
                      disabled={loadingGroups || !hasWhatsAppInstance}
                      className="px-4 py-2.5 rounded-xl bg-purple-600/20 hover:bg-purple-600/30 border border-purple-500/40 text-purple-200 text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50 whitespace-nowrap"
                    >
                      {loadingGroups ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Search className="h-4 w-4" />
                      )}
                      Buscar Meus Grupos
                    </button>
                  )}
                </div>

                {targetMode === 'group' && groups.length > 0 && (
                  <div className="space-y-2 pt-1">
                    {groups.length > 5 && (
                      <input
                        type="text"
                        value={groupFilter}
                        onChange={(e) => setGroupFilter(e.target.value)}
                        placeholder="Filtrar grupo pelo nome..."
                        className="w-full px-3 py-1.5 rounded-lg bg-black/40 border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-purple-500"
                      />
                    )}
                    <div className="max-h-40 overflow-y-auto custom-scrollbar space-y-1.5 pr-1">
                      {filteredGroups.map((g) => {
                        const selected = ownerPhone.trim() === g.id;
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() => {
                              setOwnerPhone(g.id);
                              setTargetMode('group');
                              setDirty(true);
                              toast.success(`Grupo "${g.subject}" selecionado!`);
                            }}
                            className={`w-full text-left px-3 py-2 rounded-xl border transition-all flex items-center justify-between gap-2 ${
                              selected
                                ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200'
                                : 'bg-black/40 hover:bg-white/5 border-white/10 text-zinc-200'
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-bold truncate">{g.subject}</p>
                              <p className="text-[10px] font-mono text-zinc-400 truncate">{g.id}</p>
                            </div>
                            <div className="flex items-center gap-2 flex-shrink-0">
                              {g.size > 0 && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/10 text-zinc-300">
                                  {g.size} membros
                                </span>
                              )}
                              {selected && <CheckCircle2 className="h-4 w-4 text-emerald-400" />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Lista de Automações (Toggles) */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-black uppercase tracking-wider text-zinc-400 px-1">
                  Automações & Relatórios
                </h3>

                {automationItems.map((item) => {
                  const active = Boolean(config[item.key]);
                  const disabledByMaster = !config.enabled && item.key !== 'notifyOwnerOnPayment';

                  return (
                    <div
                      key={item.key}
                      className={`p-3.5 rounded-2xl border transition-all flex items-center justify-between gap-3 ${
                        active && !disabledByMaster
                          ? 'bg-white/[0.04] border-white/15'
                          : 'bg-white/[0.015] border-white/5 opacity-70'
                      }`}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="h-9 w-9 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center flex-shrink-0 mt-0.5">
                          {item.icon}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="text-sm font-bold text-white">{item.title}</p>
                            {item.badge && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-zinc-300">
                                {item.badge}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                            {item.description}
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => toggleKey(item.key)}
                        className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ${
                          active ? 'bg-emerald-500' : 'bg-zinc-700'
                        }`}
                        aria-label={`Alternar ${item.title}`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ${
                            active ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Disparos Manuais / Testes Imediatos */}
              <div className="p-4 rounded-2xl bg-white/[0.03] border border-white/10 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-black uppercase tracking-wider text-zinc-300 flex items-center gap-1.5">
                      <Play className="h-3.5 w-3.5 text-emerald-400" />
                      Testar / Enviar Agora no WhatsApp
                    </h3>
                    <p className="text-[11px] text-zinc-400 mt-0.5">
                      Dispare qualquer relatório na hora para conferir como chega no WhatsApp do patrão/grupo.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={runningAction !== null || !hasWhatsAppInstance}
                    onClick={() => handleTriggerAction('run_daily', 'Resumo Diário')}
                    className="px-3.5 py-2.5 rounded-xl bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 text-blue-200 text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                  >
                    {runningAction === 'run_daily' ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Clock className="h-3.5 w-3.5" />
                    )}
                    Enviar Resumo Diário
                  </button>

                  <button
                    type="button"
                    disabled={runningAction !== null || !hasWhatsAppInstance}
                    onClick={() => handleTriggerAction('run_weekly', 'Relatório Semanal')}
                    className="px-3.5 py-2.5 rounded-xl bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/30 text-purple-200 text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                  >
                    {runningAction === 'run_weekly' ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <TrendingUp className="h-3.5 w-3.5" />
                    )}
                    Enviar Relatório Semanal
                  </button>

                  <button
                    type="button"
                    disabled={runningAction !== null || !hasWhatsAppInstance}
                    onClick={() => handleTriggerAction('run_monthly', 'Relatório Mensal')}
                    className="px-3.5 py-2.5 rounded-xl bg-pink-500/15 hover:bg-pink-500/25 border border-pink-500/30 text-pink-200 text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                  >
                    {runningAction === 'run_monthly' ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Calendar className="h-3.5 w-3.5" />
                    )}
                    Enviar Relatório Mensal
                  </button>

                  <button
                    type="button"
                    disabled={runningAction !== null || !hasWhatsAppInstance}
                    onClick={() => handleTriggerAction('run_reminders', 'Cobrança de Parcelas')}
                    className="px-3.5 py-2.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                  >
                    {runningAction === 'run_reminders' ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Bell className="h-3.5 w-3.5" />
                    )}
                    Verificar & Cobrar Parcelas
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 sm:px-6 py-4 border-t border-white/10 bg-black/40 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 text-xs font-bold transition-all"
          >
            Fechar
          </button>

          <button
            type="button"
            disabled={saving || loading}
            onClick={() => handleSave(false)}
            className="px-6 py-2.5 rounded-xl text-white text-xs font-black uppercase tracking-wider flex items-center gap-2 hover:brightness-110 active:scale-95 transition-all shadow-lg disabled:opacity-50 cursor-pointer"
            style={{ backgroundColor: pc }}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {dirty ? 'Salvar Alterações' : 'Salvar Configurações'}
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};

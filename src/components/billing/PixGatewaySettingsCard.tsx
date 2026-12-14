import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Save,
  ShieldCheck,
  Webhook,
  QrCode,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  getPixConfig,
  savePixConfig,
  testPixConnection,
  registerPixWebhook,
  reconcilePixCharges,
  type PixGatewayPublicConfig,
} from '@/services/pixGatewayService';

export const PixGatewaySettingsCard: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [registeringWh, setRegisteringWh] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [healing7d, setHealing7d] = useState(false);
  const [webhookCheck, setWebhookCheck] = useState<{
    checked: boolean;
    url: string | null;
    matchesDirect: boolean;
  } | null>(null);
  const [config, setConfig] = useState<PixGatewayPublicConfig | null>(null);

  const [environment, setEnvironment] = useState<'production' | 'sandbox'>('production');
  const [pixKey, setPixKey] = useState('');
  const [cooperativa, setCooperativa] = useState('');
  const [conta, setConta] = useState('');
  const [isActive, setIsActive] = useState(true);

  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [caPem, setCaPem] = useState('');
  const [webhookUrlOverride, setWebhookUrlOverride] = useState('');

  const loadConfig = async () => {
    setLoading(true);
    try {
      const data = await getPixConfig();
      setConfig(data);
      if (data.gateway) {
        setEnvironment(data.gateway.environment || 'production');
        setPixKey(data.gateway.pix_key || data.credentialsStatus.envPixKey || '');
        setCooperativa(data.gateway.cooperativa || '');
        setConta(data.gateway.conta || '');
        setIsActive(data.gateway.is_active);
      } else if (data.credentialsStatus.envPixKey) {
        setPixKey(data.credentialsStatus.envPixKey);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Nao foi possivel carregar a configuracao Sicredi Pix.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
  }, []);

  const handleFileUpload = (setter: (val: string) => void, label: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setter(content);
      toast.success(`${label} carregado (${file.name}). Clique em Salvar.`);
    };
    reader.readAsText(file);
  };

  const handleSave = async () => {
    if (!pixKey.trim()) {
      toast.error('Informe a Chave Pix da conta Sicredi (ex: 16659675000187).');
      return;
    }
    setSaving(true);
    try {
      const res = await savePixConfig({
        environment,
        pix_key: pixKey.trim(),
        cooperativa: cooperativa.trim(),
        conta: conta.trim(),
        is_active: isActive,
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
        certPem: certPem.trim() || undefined,
        keyPem: keyPem.trim() || undefined,
        caPem: caPem.trim() || undefined,
      });
      setConfig(res);
      setClientId('');
      setClientSecret('');
      setCertPem('');
      setKeyPem('');
      setCaPem('');
      toast.success('Configuracao Sicredi Pix salva com criptografia!');
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao salvar configuracao Sicredi Pix.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await testPixConnection();
      setWebhookCheck({
        checked: true,
        url: res.webhookConfiguredUrl ?? null,
        matchesDirect: Boolean(res.webhookMatchesDirect),
      });
      if (res.webhookMatchesDirect) {
        toast.success(`${res.message} Webhook direto BORDA-AI ativo no Sicredi.`);
      } else {
        toast.warning(
          `${res.message} Atencao: webhook no Sicredi (${res.webhookConfiguredUrl || 'nao configurado'}) nao aponta para o BORDA-AI.`
        );
      }
      await loadConfig();
    } catch (err: any) {
      toast.error(err?.message || 'Falha no teste mTLS/OAuth2 Sicredi.');
      await loadConfig();
    } finally {
      setTesting(false);
    }
  };

  const handleRegisterWebhook = async () => {
    setRegisteringWh(true);
    try {
      const res = await registerPixWebhook(webhookUrlOverride.trim() || undefined);
      setWebhookCheck({
        checked: true,
        url: res.webhookUrl,
        matchesDirect: !webhookUrlOverride.trim(),
      });
      toast.success(`Webhook registrado no Sicredi: ${res.webhookUrl}`);
      await loadConfig();
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao registrar webhook no Sicredi.');
    } finally {
      setRegisteringWh(false);
    }
  };

  const formatReconcileToast = (res: Awaited<ReturnType<typeof reconcilePixCharges>>, label: string) => {
    const alreadyPaid = res.reconciledAlreadyPaidCount || 0;
    const healed = res.webhookHealth?.some((w) => w.healed);
    if (res.settledCount > 0) {
      window.dispatchEvent(new CustomEvent('borda_orders_changed'));
      toast.success(
        `${res.settledCount} pedido(s) baixado(s) automaticamente${alreadyPaid ? ` (+${alreadyPaid} ja baixado(s) manualmente sincronizado(s))` : ''}${healed ? ' e webhook reparado!' : '!'}`
      );
    } else if (alreadyPaid > 0) {
      window.dispatchEvent(new CustomEvent('borda_orders_changed'));
      toast.success(
        `${alreadyPaid} cobranca(s) sincronizada(s) sem duplicar caixa (pedidos ja baixados manualmente)${healed ? ' e webhook reparado!' : '.'}`
      );
    } else {
      toast.info(
        `Conciliacao (${label}) concluida: ${res.checkedReceivedCount} Pix recebidos${healed ? ', webhook direto BORDA-AI re-registrado' : ''}, nenhum pendente novo.`
      );
    }
  };

  const handleReconcile = async () => {
    setReconciling(true);
    try {
      const res = await reconcilePixCharges(48);
      formatReconcileToast(res, '48h');
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao conciliar Pix recebidos.');
    } finally {
      setReconciling(false);
    }
  };

  const handleHealAndReconcile7d = async () => {
    setHealing7d(true);
    try {
      const res = await reconcilePixCharges(168, {
        autoHealWebhook: true,
        verifyOpenCharges: true,
      });
      formatReconcileToast(res, '7 dias');
      await loadConfig();
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao conciliar 7 dias / reparar webhook.');
    } finally {
      setHealing7d(false);
    }
  };

  if (loading) {
    return (
      <div className="glass-panel p-8 rounded-3xl border border-white/10 flex items-center justify-center gap-3 text-zinc-400 text-xs font-bold">
        <RefreshCw className="h-4 w-4 animate-spin text-emerald-400" />
        Carregando configuracao Pix Sicredi...
      </div>
    );
  }

  const cs = config?.credentialsStatus;

  return (
    <div className="space-y-6">
      {/* Status Banner */}
      <div className="glass-panel p-6 rounded-3xl border border-white/10 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className={`h-12 w-12 rounded-2xl flex items-center justify-center border ${
            config?.configured
              ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-400'
              : 'bg-amber-500/20 border-amber-500/30 text-amber-400'
          }`}>
            <QrCode className="h-6 w-6" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-black text-white">Sicredi API Pix (mTLS Oficial)</h3>
              <span className={`text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full border ${
                config?.configured
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/20 text-amber-300 border-amber-500/30'
              }`}>
                {config?.configured ? 'Pronto para Cobrar' : 'Configuracao Pendente'}
              </span>
              {cs?.usingEnvFallback && (
                <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-purple-500/20 text-purple-300 border border-purple-500/30">
                  Credenciais no Servidor (Vercel Env)
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-400 mt-1">
              Gera QR Code Pix automatico com baixa instantanea de pedidos via Webhook e Polling direto na API do Sicredi.
            </p>
            {config?.gateway?.last_tested_at && (
              <p className={`text-[11px] font-bold mt-2 flex items-center gap-1.5 ${
                config.gateway.last_test_status === 'success' ? 'text-emerald-400' : 'text-rose-400'
              }`}>
                {config.gateway.last_test_status === 'success' ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5" />
                )}
                Ultimo teste: {config.gateway.last_test_message}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleTest}
            disabled={testing}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-white transition-all cursor-pointer disabled:opacity-50"
          >
            <ShieldCheck className={`h-4 w-4 text-emerald-400 ${testing ? 'animate-pulse' : ''}`} />
            {testing ? 'Testando mTLS...' : 'Testar Conexao'}
          </button>

          <button
            type="button"
            onClick={handleReconcile}
            disabled={reconciling || healing7d}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-purple-600/20 hover:bg-purple-600/30 border border-purple-500/30 text-xs font-bold text-purple-200 transition-all cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${reconciling ? 'animate-spin' : ''}`} />
            {reconciling ? 'Conciliando...' : 'Conciliar 48h'}
          </button>

          <button
            type="button"
            onClick={handleHealAndReconcile7d}
            disabled={reconciling || healing7d}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 text-xs font-bold text-amber-200 transition-all cursor-pointer disabled:opacity-50"
          >
            <Webhook className={`h-4 w-4 ${healing7d ? 'animate-pulse' : ''}`} />
            {healing7d ? 'Reparando...' : 'Conciliar 7 dias + Reparar Webhook'}
          </button>
        </div>
      </div>

      {/* Main Config Form */}
      <div className="glass-panel p-6 rounded-3xl border border-white/10 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="md:col-span-2 space-y-1.5">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
              Chave Pix Recebedora (CNPJ/EVP/Telefone)
            </label>
            <input
              type="text"
              value={pixKey}
              onChange={(e) => setPixKey(e.target.value)}
              placeholder="16659675000187"
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:border-emerald-500 outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
              Cooperativa (4 digitos)
            </label>
            <input
              type="text"
              value={cooperativa}
              onChange={(e) => setCooperativa(e.target.value)}
              placeholder="0718"
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:border-emerald-500 outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
              Conta Sicredi
            </label>
            <input
              type="text"
              value={conta}
              onChange={(e) => setConta(e.target.value)}
              placeholder="147314"
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:border-emerald-500 outline-none"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-center">
          <div className="space-y-1.5">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
              Ambiente API Sicredi
            </label>
            <select
              value={environment}
              onChange={(e) => setEnvironment(e.target.value as 'production' | 'sandbox')}
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:border-emerald-500 outline-none"
            >
              <option value="production">Producao (api-pix.sicredi.com.br)</option>
              <option value="sandbox">Homologacao (api-pix-h.sicredi.com.br)</option>
            </select>
          </div>

          <div className="md:col-span-2 flex items-center justify-between p-3.5 rounded-2xl bg-white/5 border border-white/10">
            <div>
              <span className="text-xs font-black text-white block">Ativar Pix Automatico nas Cobrancas</span>
              <span className="text-[11px] text-zinc-400">Libera o botao "Gerar Pix Automatico (Sicredi)" nos pedidos e fechamentos.</span>
            </div>
            <button
              type="button"
              onClick={() => setIsActive(!isActive)}
              className={`w-12 h-6 rounded-full p-0.5 transition-colors cursor-pointer ${
                isActive ? 'bg-emerald-500' : 'bg-zinc-700'
              }`}
            >
              <div className={`w-5 h-5 rounded-full bg-white transition-transform ${isActive ? 'translate-x-6' : 'translate-x-0'}`} />
            </button>
          </div>
        </div>

        {/* Credentials Section */}
        <div className="border-t border-white/10 pt-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <h4 className="text-xs font-black uppercase tracking-widest text-purple-300">
                Credenciais OAuth2 & Certificado mTLS (Criptografadas no Servidor)
              </h4>
              <p className="text-[11px] text-zinc-400">
                Deixe em branco para manter os valores atuais salvos ou usando as variaveis de ambiente do Vercel.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
              <span className={`px-2 py-0.5 rounded-md ${cs?.hasClientId ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-500'}`}>
                Client ID {cs?.hasClientId ? 'OK' : 'Pendente'}
              </span>
              <span className={`px-2 py-0.5 rounded-md ${cs?.hasClientSecret ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-500'}`}>
                Secret {cs?.hasClientSecret ? 'OK' : 'Pendente'}
              </span>
              <span className={`px-2 py-0.5 rounded-md ${cs?.hasCertPem ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-500'}`}>
                Certificado .cer {cs?.hasCertPem ? 'OK' : 'Pendente'}
              </span>
              <span className={`px-2 py-0.5 rounded-md ${cs?.hasKeyPem ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-500'}`}>
                Chave .key {cs?.hasKeyPem ? 'OK' : 'Pendente'}
              </span>
              <span className={`px-2 py-0.5 rounded-md ${cs?.hasCaPem ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-400'}`}>
                Cadeia CA {cs?.hasCaPem ? 'OK' : 'Padrao'}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
                Client ID (Portal Desenvolvedor)
              </label>
              <input
                type="text"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder={cs?.hasClientId ? '•••••••• (ja configurado — digite apenas para substituir)' : 'Cole o Client ID'}
                className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-white focus:border-purple-500 outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400">
                Client Secret
              </label>
              <input
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={cs?.hasClientSecret ? '•••••••• (ja configurado — digite apenas para substituir)' : 'Cole o Client Secret'}
                className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-white focus:border-purple-500 outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <label className="p-3.5 rounded-2xl bg-white/5 border border-white/10 hover:border-emerald-500/40 cursor-pointer flex items-center justify-between gap-2">
              <div>
                <span className="text-xs font-bold text-white block">Certificado (.cer / .pem)</span>
                <span className="text-[10px] text-zinc-400">
                  {certPem ? 'Novo arquivo pronto' : cs?.hasCertPem ? 'Ja configurado' : 'Selecionar .cer'}
                </span>
              </div>
              <Upload className="h-4 w-4 text-emerald-400 shrink-0" />
              <input type="file" accept=".cer,.crt,.pem" className="hidden" onChange={handleFileUpload(setCertPem, 'Certificado .cer')} />
            </label>

            <label className="p-3.5 rounded-2xl bg-white/5 border border-white/10 hover:border-emerald-500/40 cursor-pointer flex items-center justify-between gap-2">
              <div>
                <span className="text-xs font-bold text-white block">Chave Privada (.key)</span>
                <span className="text-[10px] text-zinc-400">
                  {keyPem ? 'Novo arquivo pronto' : cs?.hasKeyPem ? 'Ja configurada' : 'Selecionar .key'}
                </span>
              </div>
              <Upload className="h-4 w-4 text-emerald-400 shrink-0" />
              <input type="file" accept=".key,.pem" className="hidden" onChange={handleFileUpload(setKeyPem, 'Chave Privada .key')} />
            </label>

            <label className="p-3.5 rounded-2xl bg-white/5 border border-white/10 hover:border-purple-500/40 cursor-pointer flex items-center justify-between gap-2">
              <div>
                <span className="text-xs font-bold text-white block">Cadeia CA Sicredi (.cer)</span>
                <span className="text-[10px] text-zinc-400">
                  {caPem ? 'Novo arquivo pronto' : cs?.hasCaPem ? 'Ja configurada' : 'Opcional (.cer)'}
                </span>
              </div>
              <Upload className="h-4 w-4 text-purple-400 shrink-0" />
              <input type="file" accept=".cer,.crt,.pem" className="hidden" onChange={handleFileUpload(setCaPem, 'Cadeia CA Sicredi')} />
            </label>
          </div>
        </div>

        {/* Webhook Registration */}
        <div className="border-t border-white/10 pt-5 flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="flex-1 space-y-1.5">
            <label className="text-[11px] font-black uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
              <Webhook className="h-3.5 w-3.5 text-emerald-400" />
              Webhook Unificado (Bacen permite 1 URL por Chave Pix)
            </label>
            <input
              type="text"
              value={webhookUrlOverride}
              onChange={(e) => setWebhookUrlOverride(e.target.value)}
              placeholder={config?.gateway?.webhook_url || 'Padrao automatico: https://borda-ai.vercel.app/api/pix/webhook (direto no BORDA-AI)'}
              className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-zinc-200 focus:border-emerald-500 outline-none"
            />
            {webhookCheck?.checked && (
              <p className={`text-[11px] font-semibold flex items-center gap-1.5 ${webhookCheck.matchesDirect ? 'text-emerald-400' : 'text-amber-300'}`}>
                {webhookCheck.matchesDirect ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                {webhookCheck.matchesDirect
                  ? `Sicredi apontando diretamente para o BORDA-AI (${webhookCheck.url})`
                  : `Sicredi retornou webhook diferente/ausente: ${webhookCheck.url || 'nenhum'} — clique em "Registrar Webhook" ou "Conciliar 7 dias + Reparar Webhook"`}
              </p>
            )}
            {config?.gateway?.webhook_registered_at && (
              <p className="text-[11px] text-emerald-400 font-semibold">
                Webhook ativo registrado em {new Date(config.gateway.webhook_registered_at).toLocaleString('pt-BR')}
              </p>
            )}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleRegisterWebhook}
              disabled={registeringWh}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-200 text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
            >
              <Webhook className="h-4 w-4" />
              {registeringWh ? 'Registrando...' : 'Registrar Webhook'}
            </button>

            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:brightness-110 text-white text-xs font-black shadow-lg shadow-emerald-500/25 transition-all cursor-pointer disabled:opacity-50"
            >
              {saving ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {saving ? 'Salvando...' : 'Salvar Configuracao'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

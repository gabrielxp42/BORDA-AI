import crypto from 'crypto';
import { createSicrediImmediateCharge } from './providers/sicrediPix.js';
import type { PaymentGatewayRow } from './providers/types.js';
import { getSupabaseAdmin } from './supabaseAdmin.js';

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

export const DEFAULT_GABI_CONFIG: GabiExecutiveConfig = {
  enabled: true,
  notifyOwnerOnPayment: true,
  autoRemindInstallments: true,
  attachAutoPixOnReminders: true,
  dailySummary: true,
  weeklyReport: true,
  monthlyReport: true,
};

export interface EvolutionGroupSummary {
  id: string;
  subject: string;
  size: number;
}

interface StoredTemplate {
  id: string;
  enabled?: boolean;
  templateText?: string;
}

export interface TenantGabiContext {
  userId: string;
  systemName: string;
  ownerPhone: string | null;
  pixKey: string | null;
  instanceId: string | null;
  apiUrl: string | null;
  apiKey: string | null;
  gateway: PaymentGatewayRow | null;
  templates: StoredTemplate[];
  config: GabiExecutiveConfig;
  settingsRowId: string;
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const METADATA_REGEX = /<!--PAYMENT_METADATA:([\s\S]*?)-->/;
const round2 = (v: number): number => Math.round((Number(v) || 0) * 100) / 100;

export function normalizeWhatsAppTarget(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@g.us') || trimmed.includes('@s.whatsapp.net')) {
    return trimmed;
  }
  if (/^\d{10,}-\d{6,}$/.test(trimmed)) {
    return `${trimmed}@g.us`;
  }
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length >= 15 && digits.startsWith('120363')) {
    return `${digits}@g.us`;
  }
  if (digits.startsWith('0') && digits.length > 10) {
    digits = digits.slice(1);
  }
  if (digits.length < 10) return null;
  return digits.startsWith('55') ? digits : `55${digits}`;
}

export function formatBrl(v: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
}

export function getBrDateParts(date: Date = new Date()): {
  dateStr: string;
  hour: number;
  weekday: number;
  day: number;
  month: number;
  year: number;
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = fmt.formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const hour = Number(get('hour')) % 24;
  const wkMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const weekday = wkMap[get('weekday')] ?? 0;
  const dateStr = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { dateStr, hour, weekday, day, month, year };
}

function addDaysToYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function diffDaysYmd(targetYmd: string, baseYmd: string): number {
  const [y1, m1, d1] = targetYmd.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = baseYmd.slice(0, 10).split('-').map(Number);
  if (!y1 || !y2) return 0;
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t1 - t2) / 86_400_000);
}

function formatYmdBr(ymd?: string | null): string {
  if (!ymd) return '';
  const [y, m, d] = ymd.slice(0, 10).split('-');
  if (!y || !m || !d) return ymd;
  return `${d}/${m}/${y}`;
}

function toBrYmd(isoOrYmd?: string | null): string | null {
  if (!isoOrYmd) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrYmd.trim())) return isoOrYmd.trim();
  const dt = new Date(isoOrYmd);
  if (Number.isNaN(dt.getTime())) return null;
  return getBrDateParts(dt).dateStr;
}

function formatGrowth(current: number, previous: number): string {
  if (previous <= 0.009) {
    return current > 0 ? '📈 +100% (sem base anterior)' : '➖ 0%';
  }
  const pct = ((current - previous) / previous) * 100;
  const rounded = Math.round(pct * 10) / 10;
  if (rounded > 0) return `📈 +${rounded}%`;
  if (rounded < 0) return `📉 ${rounded}%`;
  return '➖ 0%';
}

function generateBordaTxid(): string {
  const bytes = crypto.randomBytes(27);
  let suffix = '';
  for (let i = 0; i < 27; i++) suffix += ALNUM[bytes[i] % ALNUM.length];
  return `BORDA${suffix}`;
}

function parseJsonSafe(raw?: string | null): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseOrderMetadata(notes?: string | null): { cleanNotes: string; metadata: Record<string, any> } {
  if (!notes) return { cleanNotes: '', metadata: {} };
  const match = notes.match(METADATA_REGEX);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object') {
        return { cleanNotes: notes.replace(METADATA_REGEX, '').trim(), metadata: parsed };
      }
    } catch {
      // ignore
    }
  }
  return { cleanNotes: notes, metadata: {} };
}

function isOrderInAgreement(order: { payment_status?: string | null; notes?: string | null }): boolean {
  if (order.payment_status === 'in_agreement') return true;
  const { cleanNotes, metadata } = parseOrderMetadata(order.notes);
  return (
    (Boolean(metadata.agreementId) && !metadata.agreementSettledAt) ||
    (order.payment_status !== 'paid' && /\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo/i.test(cleanNotes))
  );
}

function outstandingOrderAmount(order: { payment_status?: string | null; total_amount?: number | string | null; notes?: string | null }): number {
  const total = Number(order.total_amount || 0);
  if (order.payment_status === 'paid' || isOrderInAgreement(order)) return 0;
  if (order.payment_status !== 'half_paid') return Math.max(0, total);
  const { metadata } = parseOrderMetadata(order.notes);
  const deposit = Number(metadata.depositAmount);
  return Math.max(0, round2(total - (Number.isFinite(deposit) && deposit > 0 ? deposit : total / 2)));
}

function getOrderCashReceipts(order: {
  id: string;
  payment_status?: string | null;
  total_amount?: number | string | null;
  notes?: string | null;
  created_at: string;
}): Array<{ amount: number; dateYmd: string }> {
  const { metadata, cleanNotes } = parseOrderMetadata(order.notes);
  const total = Number(order.total_amount || 0);
  const mainDate = toBrYmd(metadata.paidAt || order.created_at) || getBrDateParts().dateStr;
  const history = Array.isArray(metadata.history) ? metadata.history : [];
  const lastDeposit = [...history].reverse().find((h: any) => h?.status === 'half_paid');

  if (
    metadata.agreementId ||
    order.payment_status === 'in_agreement' ||
    /\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo/i.test(cleanNotes)
  ) {
    const origDeposit = Number(
      metadata.agreementOriginalDeposit ??
        lastDeposit?.amount ??
        (order.payment_status === 'in_agreement' ? metadata.depositAmount : 0) ??
        0
    );
    const depDate =
      toBrYmd(metadata.agreementOriginalPaidAt || lastDeposit?.timestamp || metadata.paidAt || order.created_at) || mainDate;
    return origDeposit > 0 ? [{ amount: origDeposit, dateYmd: depDate }] : [];
  }

  if (order.payment_status === 'half_paid') {
    const dep = Number(metadata.depositAmount);
    const amt = Number.isFinite(dep) && dep > 0 ? dep : round2(total / 2);
    return amt > 0 ? [{ amount: amt, dateYmd: mainDate }] : [];
  }

  if (order.payment_status !== 'paid') return [];

  const discount = Number(metadata.discountAmount || 0);
  const received = Math.max(0, round2(total - (Number.isFinite(discount) && discount > 0 ? discount : 0)));
  const deposit = Number(metadata.depositAmount || 0);
  if (deposit > 0 && deposit <= received && lastDeposit) {
    const depDate = toBrYmd(lastDeposit.timestamp) || mainDate;
    const out = [{ amount: deposit, dateYmd: depDate }];
    const rest = round2(received - deposit);
    if (rest > 0) out.push({ amount: rest, dateYmd: mainDate });
    return out;
  }
  return received > 0 ? [{ amount: received, dateYmd: mainDate }] : [];
}

function isOrderLinkedTx(tx: { order_id?: string | null; notes?: string | null }): boolean {
  if (tx.order_id) return true;
  const meta = parseJsonSafe(tx.notes);
  if (Array.isArray(meta.orderIds) && meta.orderIds.length > 0) return true;
  if (meta.orderId) return true;
  return false;
}

export async function resolveTenantGabiContext(userId: string): Promise<TenantGabiContext> {
  const admin = getSupabaseAdmin();

  const { data: userProfile } = await admin
    .from('profiles')
    .select('whatsapp_instance_id, whatsapp_api_url, whatsapp_api_key')
    .eq('id', userId)
    .maybeSingle();

  const instanceId = userProfile?.whatsapp_instance_id?.trim() || null;
  let apiUrl = userProfile?.whatsapp_api_url?.trim() || null;
  let apiKey = userProfile?.whatsapp_api_key?.trim() || null;

  if (!apiUrl || !apiKey) {
    const { data: globalCred } = await admin
      .from('profiles')
      .select('whatsapp_api_url, whatsapp_api_key')
      .not('whatsapp_api_url', 'is', null)
      .not('whatsapp_api_key', 'is', null)
      .limit(1)
      .maybeSingle();

    apiUrl = apiUrl || globalCred?.whatsapp_api_url?.trim() || null;
    apiKey = apiKey || globalCred?.whatsapp_api_key?.trim() || null;
  }

  const { data: userSettings } = await admin
    .from('company_settings')
    .select('id, system_name, owner_phone, pix_key, whatsapp_templates, gabi_executive_config')
    .eq('id', userId)
    .maybeSingle();

  const fallbackSettings = !userSettings
    ? (
        await admin
          .from('company_settings')
          .select('id, system_name, owner_phone, pix_key, whatsapp_templates, gabi_executive_config')
          .eq('id', 'default')
          .maybeSingle()
      ).data
    : null;

  const settings = userSettings || fallbackSettings;
  const rawCfg = (settings?.gabi_executive_config && typeof settings.gabi_executive_config === 'object'
    ? settings.gabi_executive_config
    : {}) as Partial<GabiExecutiveConfig>;

  const config: GabiExecutiveConfig = {
    ...DEFAULT_GABI_CONFIG,
    ...rawCfg,
  };

  const { data: gw } = await admin
    .from('payment_gateways')
    .select('*')
    .eq('user_id', userId)
    .eq('provider', 'sicredi_pix')
    .eq('is_active', true)
    .maybeSingle();

  return {
    userId,
    systemName: settings?.system_name || 'GUAÇU BORDADOS',
    ownerPhone: normalizeWhatsAppTarget(settings?.owner_phone),
    pixKey: settings?.pix_key?.trim() || null,
    instanceId,
    apiUrl,
    apiKey,
    gateway: (gw as PaymentGatewayRow | null) || null,
    templates: Array.isArray(settings?.whatsapp_templates) ? (settings.whatsapp_templates as StoredTemplate[]) : [],
    config,
    settingsRowId: userSettings?.id || userId,
  };
}

export async function saveTenantGabiConfig(
  userId: string,
  payload: { ownerPhone?: string; config?: Partial<GabiExecutiveConfig> }
): Promise<{ ownerPhone: string | null; config: GabiExecutiveConfig }> {
  const admin = getSupabaseAdmin();
  const current = await resolveTenantGabiContext(userId);
  const nextConfig: GabiExecutiveConfig = {
    ...current.config,
    ...(payload.config || {}),
  };
  const nextOwner =
    payload.ownerPhone !== undefined
      ? normalizeWhatsAppTarget(payload.ownerPhone) || payload.ownerPhone.trim() || null
      : current.ownerPhone;

  const { data: existingRow } = await admin
    .from('company_settings')
    .select('id')
    .eq('id', userId)
    .maybeSingle();

  if (existingRow?.id) {
    await admin
      .from('company_settings')
      .update({
        owner_phone: nextOwner,
        gabi_executive_config: nextConfig,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId);
  } else {
    await admin.from('company_settings').insert({
      id: userId,
      system_name: current.systemName,
      owner_phone: nextOwner,
      gabi_executive_config: nextConfig,
      updated_at: new Date().toISOString(),
    });
  }

  return { ownerPhone: nextOwner, config: nextConfig };
}

export async function sendEvolutionTextDirect(
  ctx: Pick<TenantGabiContext, 'apiUrl' | 'apiKey' | 'instanceId'>,
  target: string,
  text: string
): Promise<boolean> {
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) {
    throw new Error('WhatsApp Evolution API não configurada para este usuário.');
  }
  const dest = normalizeWhatsAppTarget(target);
  if (!dest) throw new Error('Destino WhatsApp inválido.');

  const cleanUrl = ctx.apiUrl.replace(/\/$/, '');
  const resp = await fetch(`${cleanUrl}/message/sendText/${encodeURIComponent(ctx.instanceId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: ctx.apiKey,
    },
    body: JSON.stringify({
      number: dest,
      text,
      delay: /^000201/i.test(text.trim()) ? 700 : 1200,
      linkPreview: false,
    }),
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => '');
    throw new Error(`Evolution API retornou HTTP ${resp.status}: ${bodyText.slice(0, 180)}`);
  }
  return true;
}

export async function listEvolutionGroupsForTenant(userId: string): Promise<EvolutionGroupSummary[]> {
  const ctx = await resolveTenantGabiContext(userId);
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) {
    throw new Error('Conecte seu WhatsApp (Evolution API) antes de listar grupos.');
  }

  const cleanUrl = ctx.apiUrl.replace(/\/$/, '');
  const resp = await fetch(
    `${cleanUrl}/group/fetchAllGroups/${encodeURIComponent(ctx.instanceId)}?getParticipants=false`,
    {
      method: 'GET',
      headers: { apikey: ctx.apiKey },
    }
  );

  if (!resp.ok) {
    throw new Error(`Não foi possível listar grupos da Evolution API (HTTP ${resp.status}).`);
  }

  const raw = await resp.json().catch(() => []);
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.groups) ? raw.groups : [];
  return arr
    .map((g: any) => ({
      id: String(g?.id || g?.jid || '').trim(),
      subject: String(g?.subject || g?.name || 'Grupo sem nome').trim(),
      size: Number(g?.size || g?.participants?.length || 0),
    }))
    .filter((g: EvolutionGroupSummary) => g.id.includes('@g.us'))
    .sort((a: EvolutionGroupSummary, b: EvolutionGroupSummary) => a.subject.localeCompare(b.subject, 'pt-BR'));
}

async function getOrCreateInstallmentPixBrCode(
  ctx: TenantGabiContext,
  tx: { id: string; amount: number; clientId?: string | null },
  description: string
): Promise<string | null> {
  if (!ctx.gateway || !ctx.gateway.is_active) return null;
  const pixKey = (ctx.gateway.pix_key || process.env.SICREDI_PIX_KEY || '').trim();
  if (!pixKey) return null;

  const amount = round2(Number(tx.amount));
  if (amount <= 0) return null;

  const admin = getSupabaseAdmin();
  const minExpires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  const { data: existingList } = await admin
    .from('pix_charges')
    .select('id, amount, pix_copia_e_cola, transaction_ids')
    .eq('user_id', ctx.userId)
    .eq('status', 'ATIVA')
    .contains('transaction_ids', [tx.id])
    .not('pix_copia_e_cola', 'is', null)
    .gt('expires_at', minExpires)
    .order('created_at', { ascending: false })
    .limit(5);

  const reusable = (existingList || []).find(
    (c: any) =>
      Math.abs(Number(c.amount) - amount) < 0.01 &&
      Array.isArray(c.transaction_ids) &&
      c.transaction_ids.length === 1 &&
      c.transaction_ids[0] === tx.id
  );
  if (reusable?.pix_copia_e_cola) {
    return String(reusable.pix_copia_e_cola);
  }

  try {
    const txid = generateBordaTxid();
    const created = await createSicrediImmediateCharge(ctx.gateway, {
      txid,
      pixKey,
      amount,
      description: description.slice(0, 140),
      expirationSeconds: 604800,
    });

    await admin.from('pix_charges').insert({
      user_id: ctx.userId,
      gateway_id: ctx.gateway.id,
      provider: 'sicredi_pix',
      order_id: null,
      order_ids: [],
      transaction_ids: [tx.id],
      client_id: tx.clientId || null,
      txid: created.txid,
      amount,
      status: created.status,
      pix_copia_e_cola: created.pixCopiaECola,
      location: created.location,
      expires_at: created.expiresAt,
      raw_payload: created.raw,
    });

    return created.pixCopiaECola;
  } catch (err) {
    console.warn(`[gabiExecutive] Falha ao gerar Pix Sicredi para parcela ${tx.id}:`, err);
    return null;
  }
}

function interpolateTemplate(templateText: string, vars: Record<string, string>): string {
  let out = templateText;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
  }
  return out.replace(/##+/g, '#');
}

export async function runInstallmentRemindersForTenant(
  userId: string,
  opts?: { forceIgnoreWindow?: boolean }
): Promise<{ checked: number; sentClients: number; sentPixCodes: number; skippedReason?: string }> {
  const brNow = getBrDateParts();
  if (!opts?.forceIgnoreWindow && (brNow.hour < 8 || brNow.hour >= 20)) {
    return { checked: 0, sentClients: 0, sentPixCodes: 0, skippedReason: 'Fora da janela comercial (08h-20h BRT)' };
  }

  const ctx = await resolveTenantGabiContext(userId);
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) {
    return { checked: 0, sentClients: 0, sentPixCodes: 0, skippedReason: 'WhatsApp não conectado' };
  }
  if (!opts?.forceIgnoreWindow && (!ctx.config.enabled || !ctx.config.autoRemindInstallments)) {
    return { checked: 0, sentClients: 0, sentPixCodes: 0, skippedReason: 'Lembretes desativados' };
  }

  const admin = getSupabaseAdmin();
  const { data: txs } = await admin
    .from('financial_transactions')
    .select('id, amount, description, due_date, notes, status')
    .eq('user_id', userId)
    .eq('type', 'income')
    .eq('status', 'pending')
    .not('due_date', 'is', null);

  if (!txs || txs.length === 0) {
    return { checked: 0, sentClients: 0, sentPixCodes: 0 };
  }

  const todayStr = brNow.dateStr;
  let sentClients = 0;
  let sentPixCodes = 0;
  const MAX_PER_RUN = 15;

  const upcomingTpl = ctx.templates.find((t) => t.id === 'tpl_gabi_lembrete_cliente' && t.enabled !== false);
  const overdueTpl = ctx.templates.find((t) => t.id === 'tpl_gabi_parcela_atrasada' && t.enabled !== false);

  for (const tx of txs) {
    if (sentClients >= MAX_PER_RUN) break;
    if (!tx.due_date || !tx.notes) continue;

    const meta = parseJsonSafe(tx.notes);
    if (meta.autoRemindDue === false || meta.notifyClientOnDue === false) continue;

    const clientPhone = normalizeWhatsAppTarget(meta.clientPhone);
    if (!clientPhone) continue;

    const dueYmd = toBrYmd(tx.due_date);
    if (!dueYmd) continue;

    const daysDiff = diffDaysYmd(dueYmd, todayStr);
    const remindedDates: string[] = Array.isArray(meta.reminded_dates) ? [...meta.reminded_dates] : [];
    const overdueDates: string[] = Array.isArray(meta.overdue_reminded_dates) ? [...meta.overdue_reminded_dates] : [];

    let mode: 'upcoming' | 'overdue' | null = null;
    if (daysDiff >= 0) {
      const timing = String(meta.reminderTiming || 'both_before_and_on_due');
      const hit =
        (timing === '3_days_before' && daysDiff === 3) ||
        (timing === '1_day_before' && daysDiff === 1) ||
        (timing === 'on_due_date' && daysDiff === 0) ||
        (timing === 'both_before_and_on_due' && (daysDiff === 3 || daysDiff === 0));
      if (hit && !remindedDates.includes(todayStr)) mode = 'upcoming';
    } else {
      const overdueDays = Math.abs(daysDiff);
      const hitOverdue = overdueDays === 1 || overdueDays === 3 || overdueDays % 7 === 0;
      if (hitOverdue && !overdueDates.includes(todayStr)) mode = 'overdue';
    }

    if (!mode) continue;

    const clientName = String(meta.clientName || 'Cliente');
    const instIdx = Number(meta.installmentIndex || 1);
    const totalInst = Number(meta.totalInstallments || 1);
    const formattedDue = formatYmdBr(dueYmd);
    const amountNum = round2(Number(tx.amount || 0));
    const formattedAmount = formatBrl(amountNum);

    let brcode: string | null = null;
    if (ctx.config.attachAutoPixOnReminders && ctx.gateway) {
      brcode = await getOrCreateInstallmentPixBrCode(
        ctx,
        { id: tx.id, amount: amountNum, clientId: meta.clientId || null },
        `Parcela ${instIdx}/${totalInst} - ${clientName}`
      );
    }

    const vars = {
      nome_cliente: clientName,
      nome_oficina: ctx.systemName,
      valor_total: formattedAmount,
      valor_saldo: formattedAmount,
      previsao_entrega: formattedDue,
      numero_pedido: String(meta.associatedOrders || `${instIdx}/${totalInst}`).replace(/^#+/, ''),
      chave_pix: ctx.pixKey || 'Consulte a oficina',
    };

    let msg: string;
    if (mode === 'upcoming') {
      const dueLabel = daysDiff === 0 ? 'VENCE HOJE!' : `vence em ${daysDiff} dia(s) (${formattedDue})`;
      msg = upcomingTpl?.templateText
        ? interpolateTemplate(upcomingTpl.templateText, vars)
        : `⏰ *LEMBRETE DE PARCELA — ${ctx.systemName}*\n\n` +
          `Olá *${clientName}*! Aqui é a *Gabi*, secretária da oficina.\n\n` +
          `Passando para lembrar da sua parcela *${instIdx}/${totalInst}* que *${dueLabel}*.\n\n` +
          `💰 *Valor:* *${formattedAmount}*\n` +
          `📅 *Vencimento:* ${formattedDue}` +
          (!brcode && ctx.pixKey ? `\n🔑 *Chave PIX:* ${ctx.pixKey}` : '') +
          `\n\nQualquer dúvida estamos à disposição!`;
    } else {
      const overdueDays = Math.abs(daysDiff);
      msg = overdueTpl?.templateText
        ? interpolateTemplate(overdueTpl.templateText, vars)
        : `⚠️ *LEMBRETE AMIGÁVEL — ${ctx.systemName}*\n\n` +
          `Olá *${clientName}*! Aqui é a *Gabi*, secretária da oficina.\n\n` +
          `Notamos que a sua parcela *${instIdx}/${totalInst}* (venceu em *${formattedDue}*, há ${overdueDays} dia${overdueDays > 1 ? 's' : ''}) ainda consta em aberto no valor de *${formattedAmount}*.\n` +
          (!brcode && ctx.pixKey ? `\n🔑 *Chave PIX:* ${ctx.pixKey}\n` : '\n') +
          `Caso já tenha feito o pagamento, pode desconsiderar esta mensagem. Qualquer ajuste de data, é só nos avisar!`;
    }

    if (brcode) {
      msg += `\n\n⚡ *Pix Automático (baixa imediata):* copie o código *Pix Copia e Cola* da mensagem abaixo e cole no app do seu banco.`;
    }

    try {
      await sendEvolutionTextDirect(ctx, clientPhone, msg);
      if (brcode) {
        await new Promise((r) => setTimeout(r, 600));
        await sendEvolutionTextDirect(ctx, clientPhone, brcode);
        sentPixCodes++;
      }

      if (mode === 'upcoming') remindedDates.push(todayStr);
      else overdueDates.push(todayStr);

      await admin
        .from('financial_transactions')
        .update({
          notes: JSON.stringify({
            ...meta,
            reminded_dates: remindedDates,
            overdue_reminded_dates: overdueDates,
          }),
        })
        .eq('id', tx.id);

      sentClients++;
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) {
      console.warn(`[gabiExecutive] Falha ao enviar lembrete parcela ${tx.id}:`, err);
    }
  }

  return { checked: txs.length, sentClients, sentPixCodes };
}

async function persistLastSentField(
  userId: string,
  field: 'lastDailySentDate' | 'lastWeeklySentDate' | 'lastMonthlySentDate',
  dateStr: string
): Promise<void> {
  const ctx = await resolveTenantGabiContext(userId);
  await saveTenantGabiConfig(userId, {
    config: { ...ctx.config, [field]: dateStr },
  });
}

export async function buildAndSendDailySummaryForTenant(
  userId: string,
  opts?: { force?: boolean }
): Promise<{ sent: boolean; message?: string; skippedReason?: string }> {
  const ctx = await resolveTenantGabiContext(userId);
  const { dateStr: todayStr } = getBrDateParts();

  if (!ctx.ownerPhone) return { sent: false, skippedReason: 'WhatsApp do patrão não configurado' };
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) return { sent: false, skippedReason: 'WhatsApp não conectado' };
  if (!opts?.force && (!ctx.config.enabled || !ctx.config.dailySummary || ctx.config.lastDailySentDate === todayStr)) {
    return { sent: false, skippedReason: 'Resumo diário desativado ou já enviado hoje' };
  }

  const yesterdayStr = addDaysToYmd(todayStr, -1);
  const admin = getSupabaseAdmin();

  const [{ data: orders }, { data: txs }] = await Promise.all([
    admin
      .from('orders')
      .select('id, order_number, total_amount, payment_status, due_date, created_at, notes, clients(name)')
      .eq('user_id', userId),
    admin
      .from('financial_transactions')
      .select('id, type, amount, description, category, status, date, due_date, order_id, notes')
      .eq('user_id', userId),
  ]);

  const allOrders = (orders || []) as any[];
  const allTxs = (txs || []) as any[];

  // 1. Caixa de Ontem (sem dupla contagem)
  let yesterdayCash = 0;
  let yesterdayCount = 0;
  for (const o of allOrders) {
    for (const r of getOrderCashReceipts(o)) {
      if (r.dateYmd === yesterdayStr) {
        yesterdayCash = round2(yesterdayCash + r.amount);
        yesterdayCount++;
      }
    }
  }
  for (const t of allTxs) {
    if (t.type !== 'income' || t.status !== 'paid' || isOrderLinkedTx(t)) continue;
    const txYmd = toBrYmd(t.date || t.due_date);
    if (txYmd === yesterdayStr) {
      yesterdayCash = round2(yesterdayCash + Number(t.amount || 0));
      yesterdayCount++;
    }
  }

  // 2. Parcelas vencendo hoje, próximos 3 dias e atrasadas
  const dueToday: Array<{ label: string; amount: number }> = [];
  let next3DaysCount = 0;
  let next3DaysTotal = 0;
  let totalReceivables = 0;

  const overdueByClient = new Map<string, number>();

  for (const t of allTxs) {
    if (t.type !== 'income' || t.status !== 'pending') continue;
    const amt = round2(Number(t.amount || 0));
    if (amt <= 0) continue;
    totalReceivables = round2(totalReceivables + amt);

    const dueYmd = toBrYmd(t.due_date || t.date);
    if (!dueYmd) continue;
    const diff = diffDaysYmd(dueYmd, todayStr);
    const meta = parseJsonSafe(t.notes);
    const cName = String(meta.clientName || t.description || 'Cliente');

    if (diff === 0) {
      const idx = meta.installmentIndex && meta.totalInstallments ? ` (${meta.installmentIndex}/${meta.totalInstallments})` : '';
      dueToday.push({ label: `${cName}${idx}`, amount: amt });
    } else if (diff > 0 && diff <= 3) {
      next3DaysCount++;
      next3DaysTotal = round2(next3DaysTotal + amt);
    } else if (diff < 0) {
      overdueByClient.set(cName, round2((overdueByClient.get(cName) || 0) + amt));
    }
  }

  for (const o of allOrders) {
    const pending = outstandingOrderAmount(o);
    if (pending <= 0) continue;
    totalReceivables = round2(totalReceivables + pending);

    const dueYmd = toBrYmd(o.due_date || o.created_at);
    if (dueYmd && diffDaysYmd(dueYmd, todayStr) < 0) {
      const cName = String(o.clients?.name || 'Cliente');
      overdueByClient.set(cName, round2((overdueByClient.get(cName) || 0) + pending));
    }
  }

  const overdueList = Array.from(overdueByClient.entries())
    .sort((a, b) => b[1] - a[1]);
  const overdueTotal = round2(overdueList.reduce((acc, [, v]) => acc + v, 0));
  const dueTodayTotal = round2(dueToday.reduce((acc, d) => acc + d.amount, 0));

  const lines: string[] = [
    `👑 *BOM DIA, CHEFE! — GABI EXECUTIVA (${ctx.systemName})*`,
    `📅 Resumo de *${formatYmdBr(todayStr)}*`,
    '',
    `💰 *Caixa de Ontem (${formatYmdBr(yesterdayStr)}):* *${formatBrl(yesterdayCash)}* (${yesterdayCount} recebimento${yesterdayCount === 1 ? '' : 's'})`,
  ];

  if (dueToday.length > 0) {
    lines.push('', `📌 *Parcelas Vencendo Hoje (${dueToday.length} — ${formatBrl(dueTodayTotal)}):*`);
    dueToday.slice(0, 6).forEach((d) => lines.push(`• ${d.label}: *${formatBrl(d.amount)}*`));
    if (dueToday.length > 6) lines.push(`• ...e mais ${dueToday.length - 6} parcela(s)`);
  } else {
    lines.push('', `✅ *Parcelas Vencendo Hoje:* nenhuma pendência para hoje.`);
  }

  if (next3DaysCount > 0) {
    lines.push(`⏰ *Próximos 3 dias:* ${next3DaysCount} parcela(s) somando *${formatBrl(next3DaysTotal)}*`);
  }

  if (overdueList.length > 0) {
    lines.push('', `⚠️ *Em Atraso (${overdueList.length} cliente${overdueList.length === 1 ? '' : 's'} — ${formatBrl(overdueTotal)}):*`);
    overdueList.slice(0, 5).forEach(([name, amt]) => lines.push(`• ${name}: *${formatBrl(amt)}*`));
  } else {
    lines.push('', `🛡️ *Inadimplência:* nenhum atraso crítico hoje!`);
  }

  lines.push('', `💼 *Carteira Total a Receber:* *${formatBrl(totalReceivables)}*`, '', `Tenha um excelente dia de produção! 🚀`);

  const message = lines.join('\n');
  await sendEvolutionTextDirect(ctx, ctx.ownerPhone, message);
  await persistLastSentField(userId, 'lastDailySentDate', todayStr);

  return { sent: true, message };
}

export async function buildAndSendWeeklyReportForTenant(
  userId: string,
  opts?: { force?: boolean }
): Promise<{ sent: boolean; message?: string; skippedReason?: string }> {
  const ctx = await resolveTenantGabiContext(userId);
  const { dateStr: todayStr } = getBrDateParts();

  if (!ctx.ownerPhone) return { sent: false, skippedReason: 'WhatsApp do patrão não configurado' };
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) return { sent: false, skippedReason: 'WhatsApp não conectado' };
  if (!opts?.force && (!ctx.config.enabled || !ctx.config.weeklyReport || ctx.config.lastWeeklySentDate === todayStr)) {
    return { sent: false, skippedReason: 'Relatório semanal desativado ou já enviado hoje' };
  }

  const endCurr = addDaysToYmd(todayStr, -1);
  const startCurr = addDaysToYmd(todayStr, -7);
  const endPrev = addDaysToYmd(todayStr, -8);
  const startPrev = addDaysToYmd(todayStr, -14);

  const admin = getSupabaseAdmin();
  const [{ data: orders }, { data: txs }, { data: pixRows }] = await Promise.all([
    admin
      .from('orders')
      .select('id, total_amount, payment_status, created_at, notes, clients(name), order_items(quantity)')
      .eq('user_id', userId),
    admin
      .from('financial_transactions')
      .select('id, type, amount, status, date, due_date, order_id, notes')
      .eq('user_id', userId),
    admin
      .from('pix_charges')
      .select('amount, paid_at')
      .eq('user_id', userId)
      .eq('status', 'CONCLUIDA'),
  ]);

  const inRange = (ymd: string | null, start: string, end: string) => Boolean(ymd && ymd >= start && ymd <= end);

  let currCash = 0;
  let prevCash = 0;
  let currOrdersCount = 0;
  let currPieces = 0;
  let totalReceivables = 0;
  const clientTotals = new Map<string, number>();

  for (const o of (orders || []) as any[]) {
    const createdYmd = toBrYmd(o.created_at);
    if (inRange(createdYmd, startCurr, endCurr)) {
      currOrdersCount++;
      const pcs = Array.isArray(o.order_items)
        ? o.order_items.reduce((s: number, it: any) => s + Number(it.quantity || 0), 0)
        : 0;
      currPieces += pcs;
    }

    for (const r of getOrderCashReceipts(o)) {
      if (inRange(r.dateYmd, startCurr, endCurr)) {
        currCash = round2(currCash + r.amount);
        const cName = String(o.clients?.name || 'Cliente');
        clientTotals.set(cName, round2((clientTotals.get(cName) || 0) + r.amount));
      } else if (inRange(r.dateYmd, startPrev, endPrev)) {
        prevCash = round2(prevCash + r.amount);
      }
    }

    totalReceivables = round2(totalReceivables + outstandingOrderAmount(o));
  }

  for (const t of (txs || []) as any[]) {
    if (t.type === 'income' && t.status === 'pending') {
      totalReceivables = round2(totalReceivables + Number(t.amount || 0));
    }
    if (t.type !== 'income' || t.status !== 'paid' || isOrderLinkedTx(t)) continue;
    const d = toBrYmd(t.date || t.due_date);
    const amt = Number(t.amount || 0);
    if (inRange(d, startCurr, endCurr)) {
      currCash = round2(currCash + amt);
      const meta = parseJsonSafe(t.notes);
      if (meta.clientName) {
        const cName = String(meta.clientName);
        clientTotals.set(cName, round2((clientTotals.get(cName) || 0) + amt));
      }
    } else if (inRange(d, startPrev, endPrev)) {
      prevCash = round2(prevCash + amt);
    }
  }

  let pixAutoTotal = 0;
  for (const p of (pixRows || []) as any[]) {
    if (inRange(toBrYmd(p.paid_at), startCurr, endCurr)) {
      pixAutoTotal = round2(pixAutoTotal + Number(p.amount || 0));
    }
  }

  const avgTicket = currOrdersCount > 0 ? round2(currCash / currOrdersCount) : 0;
  const pixShare = currCash > 0 ? Math.round((pixAutoTotal / currCash) * 100) : 0;
  const top3 = Array.from(clientTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const lines: string[] = [
    `📈 *RELATÓRIO EXECUTIVO SEMANAL — ${ctx.systemName}*`,
    `🗓️ Período: *${formatYmdBr(startCurr)} a ${formatYmdBr(endCurr)}*`,
    '',
    `💰 *Caixa Recebido:* *${formatBrl(currCash)}*`,
    `📊 *vs Semana Anterior:* ${formatGrowth(currCash, prevCash)} (anterior: ${formatBrl(prevCash)})`,
    `📦 *Pedidos Criados:* *${currOrdersCount}* (${currPieces.toLocaleString('pt-BR')} peças)`,
    `🎯 *Ticket Médio:* *${formatBrl(avgTicket)}*`,
    `⚡ *Pix Automático Sicredi:* *${formatBrl(pixAutoTotal)}* (${pixShare}% do caixa)`,
  ];

  if (top3.length > 0) {
    lines.push('', `🏆 *Top 3 Clientes da Semana:*`);
    top3.forEach(([name, amt], idx) => lines.push(`${idx + 1}. ${name} — *${formatBrl(amt)}*`));
  }

  lines.push('', `💼 *Saldo Total a Receber:* *${formatBrl(totalReceivables)}*`, '', `— *Gabi Executiva • BORDA AI* ✨`);

  const message = lines.join('\n');
  await sendEvolutionTextDirect(ctx, ctx.ownerPhone, message);
  await persistLastSentField(userId, 'lastWeeklySentDate', todayStr);

  return { sent: true, message };
}

export async function buildAndSendMonthlyReportForTenant(
  userId: string,
  opts?: { force?: boolean }
): Promise<{ sent: boolean; message?: string; skippedReason?: string }> {
  const ctx = await resolveTenantGabiContext(userId);
  const brNow = getBrDateParts();
  const todayStr = brNow.dateStr;

  if (!ctx.ownerPhone) return { sent: false, skippedReason: 'WhatsApp do patrão não configurado' };
  if (!ctx.apiUrl || !ctx.apiKey || !ctx.instanceId) return { sent: false, skippedReason: 'WhatsApp não conectado' };
  if (!opts?.force && (!ctx.config.enabled || !ctx.config.monthlyReport || ctx.config.lastMonthlySentDate === todayStr)) {
    return { sent: false, skippedReason: 'Relatório mensal desativado ou já enviado hoje' };
  }

  const isClosingPrevMonth = brNow.day === 1;
  let startCurr: string;
  let endCurr: string;
  let startPrev: string;
  let endPrev: string;
  let periodTitle: string;

  if (isClosingPrevMonth) {
    const prevMonthDate = new Date(Date.UTC(brNow.year, brNow.month - 2, 1));
    const prevMonthEnd = new Date(Date.UTC(brNow.year, brNow.month - 1, 0));
    const twoMonthsAgoStart = new Date(Date.UTC(brNow.year, brNow.month - 3, 1));
    const twoMonthsAgoEnd = new Date(Date.UTC(brNow.year, brNow.month - 2, 0));
    const toYmd = (d: Date) =>
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    startCurr = toYmd(prevMonthDate);
    endCurr = toYmd(prevMonthEnd);
    startPrev = toYmd(twoMonthsAgoStart);
    endPrev = toYmd(twoMonthsAgoEnd);
    periodTitle = `Fechamento de ${String(prevMonthDate.getUTCMonth() + 1).padStart(2, '0')}/${prevMonthDate.getUTCFullYear()}`;
  } else {
    startCurr = `${brNow.year}-${String(brNow.month).padStart(2, '0')}-01`;
    endCurr = todayStr;
    const prevMonthStartDt = new Date(Date.UTC(brNow.year, brNow.month - 2, 1));
    const prevMonthSameDayDt = new Date(Date.UTC(brNow.year, brNow.month - 2, Math.min(brNow.day, 28)));
    const toYmd = (d: Date) =>
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    startPrev = toYmd(prevMonthStartDt);
    endPrev = toYmd(prevMonthSameDayDt);
    periodTitle = `Parcial do Mês (${formatYmdBr(startCurr)} a ${formatYmdBr(endCurr)})`;
  }

  const admin = getSupabaseAdmin();
  const [{ data: orders }, { data: txs }, { data: pixRows }] = await Promise.all([
    admin
      .from('orders')
      .select('id, total_amount, payment_status, created_at, notes, clients(name), order_items(quantity)')
      .eq('user_id', userId),
    admin
      .from('financial_transactions')
      .select('id, type, amount, status, date, due_date, order_id, notes')
      .eq('user_id', userId),
    admin
      .from('pix_charges')
      .select('amount, paid_at')
      .eq('user_id', userId)
      .eq('status', 'CONCLUIDA'),
  ]);

  const inRange = (ymd: string | null, start: string, end: string) => Boolean(ymd && ymd >= start && ymd <= end);

  let currRevenue = 0;
  let prevRevenue = 0;
  let currExpenses = 0;
  let currOrdersCount = 0;
  let currPieces = 0;
  let totalReceivables = 0;
  const clientTotals = new Map<string, number>();

  for (const o of (orders || []) as any[]) {
    const createdYmd = toBrYmd(o.created_at);
    if (inRange(createdYmd, startCurr, endCurr)) {
      currOrdersCount++;
      const pcs = Array.isArray(o.order_items)
        ? o.order_items.reduce((s: number, it: any) => s + Number(it.quantity || 0), 0)
        : 0;
      currPieces += pcs;
    }

    for (const r of getOrderCashReceipts(o)) {
      if (inRange(r.dateYmd, startCurr, endCurr)) {
        currRevenue = round2(currRevenue + r.amount);
        const cName = String(o.clients?.name || 'Cliente');
        clientTotals.set(cName, round2((clientTotals.get(cName) || 0) + r.amount));
      } else if (inRange(r.dateYmd, startPrev, endPrev)) {
        prevRevenue = round2(prevRevenue + r.amount);
      }
    }

    totalReceivables = round2(totalReceivables + outstandingOrderAmount(o));
  }

  for (const t of (txs || []) as any[]) {
    const d = toBrYmd(t.date || t.due_date);
    const amt = Number(t.amount || 0);
    if (t.type === 'expense') {
      if (inRange(d, startCurr, endCurr)) currExpenses = round2(currExpenses + amt);
      continue;
    }
    if (t.status === 'pending') {
      totalReceivables = round2(totalReceivables + amt);
      continue;
    }
    if (t.status === 'paid' && !isOrderLinkedTx(t)) {
      if (inRange(d, startCurr, endCurr)) {
        currRevenue = round2(currRevenue + amt);
        const meta = parseJsonSafe(t.notes);
        if (meta.clientName) {
          const cName = String(meta.clientName);
          clientTotals.set(cName, round2((clientTotals.get(cName) || 0) + amt));
        }
      } else if (inRange(d, startPrev, endPrev)) {
        prevRevenue = round2(prevRevenue + amt);
      }
    }
  }

  let pixAutoTotal = 0;
  for (const p of (pixRows || []) as any[]) {
    if (inRange(toBrYmd(p.paid_at), startCurr, endCurr)) {
      pixAutoTotal = round2(pixAutoTotal + Number(p.amount || 0));
    }
  }

  const netProfit = round2(currRevenue - currExpenses);
  const avgTicket = currOrdersCount > 0 ? round2(currRevenue / currOrdersCount) : 0;
  const pixShare = currRevenue > 0 ? Math.round((pixAutoTotal / currRevenue) * 100) : 0;
  const top5 = Array.from(clientTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);

  const lines: string[] = [
    `🏆 *RELATÓRIO EXECUTIVO MENSAL — ${ctx.systemName}*`,
    `🗓️ *${periodTitle}*`,
    '',
    `💰 *Receita Liquidada:* *${formatBrl(currRevenue)}*`,
    `📊 *Crescimento vs Mês Anterior:* ${formatGrowth(currRevenue, prevRevenue)} (anterior: ${formatBrl(prevRevenue)})`,
    `💸 *Despesas Registradas:* ${formatBrl(currExpenses)}`,
    `✨ *Saldo Líquido Operacional:* *${formatBrl(netProfit)}*`,
    '',
    `📦 *Pedidos:* *${currOrdersCount}* • *Peças:* ${currPieces.toLocaleString('pt-BR')}`,
    `🎯 *Ticket Médio:* *${formatBrl(avgTicket)}*`,
    `⚡ *Pix Automático Sicredi:* *${formatBrl(pixAutoTotal)}* (${pixShare}% do caixa)`,
  ];

  if (top5.length > 0) {
    lines.push('', `👑 *Top 5 Clientes do Período:*`);
    top5.forEach(([name, amt], idx) => lines.push(`${idx + 1}. ${name} — *${formatBrl(amt)}*`));
  }

  lines.push('', `💼 *Carteira a Receber em Aberto:* *${formatBrl(totalReceivables)}*`, '', `— *Gabi Executiva • BORDA AI* 🚀`);

  const message = lines.join('\n');
  await sendEvolutionTextDirect(ctx, ctx.ownerPhone, message);
  await persistLastSentField(userId, 'lastMonthlySentDate', todayStr);

  return { sent: true, message };
}

export async function runGabiDailyScheduleAllTenants(): Promise<{
  tenantsProcessed: number;
  remindersSent: number;
  dailySent: number;
  weeklySent: number;
  monthlySent: number;
}> {
  const admin = getSupabaseAdmin();
  const brNow = getBrDateParts();

  const { data: profiles } = await admin
    .from('profiles')
    .select('id')
    .not('whatsapp_instance_id', 'is', null);

  const userIds = Array.from(new Set((profiles || []).map((p: any) => String(p.id)).filter(Boolean)));
  let remindersSent = 0;
  let dailySent = 0;
  let weeklySent = 0;
  let monthlySent = 0;

  for (const userId of userIds) {
    try {
      const rem = await runInstallmentRemindersForTenant(userId);
      remindersSent += rem.sentClients;

      const daily = await buildAndSendDailySummaryForTenant(userId);
      if (daily.sent) dailySent++;

      if (brNow.weekday === 1) {
        const weekly = await buildAndSendWeeklyReportForTenant(userId);
        if (weekly.sent) weeklySent++;
      }

      if (brNow.day === 1) {
        const monthly = await buildAndSendMonthlyReportForTenant(userId);
        if (monthly.sent) monthlySent++;
      }
    } catch (err) {
      console.error(`[gabi-daily] Erro ao processar tenant ${userId}:`, err);
    }
  }

  return {
    tenantsProcessed: userIds.length,
    remindersSent,
    dailySent,
    weeklySent,
    monthlySent,
  };
}

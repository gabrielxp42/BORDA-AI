import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  buildAndSendDailySummaryForTenant,
  buildAndSendMonthlyReportForTenant,
  buildAndSendWeeklyReportForTenant,
  type GabiExecutiveConfig,
  listEvolutionGroupsForTenant,
  resolveTenantGabiContext,
  runInstallmentRemindersForTenant,
  saveTenantGabiConfig,
} from '../_lib/gabiExecutive.js';
import {
  handleApiError,
  HttpError,
  readJsonBody,
  requireAuthenticatedUser,
  sendJson,
} from '../_lib/supabaseAdmin.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const user = await requireAuthenticatedUser(req);

    if (req.method === 'GET') {
      const ctx = await resolveTenantGabiContext(user.id);
      sendJson(res, 200, {
        ownerPhone: ctx.ownerPhone || '',
        systemName: ctx.systemName,
        hasWhatsAppInstance: Boolean(ctx.instanceId && ctx.apiUrl && ctx.apiKey),
        hasActivePixGateway: Boolean(ctx.gateway?.is_active),
        config: ctx.config,
      });
      return;
    }

    if (req.method !== 'POST') {
      throw new HttpError(405, 'Metodo nao permitido.');
    }

    const body = readJsonBody<{
      action?: 'save_config' | 'list_groups' | 'run_daily' | 'run_weekly' | 'run_monthly' | 'run_reminders';
      ownerPhone?: string;
      config?: Partial<GabiExecutiveConfig>;
    }>(req);

    switch (body.action) {
      case 'save_config': {
        const saved = await saveTenantGabiConfig(user.id, {
          ownerPhone: body.ownerPhone,
          config: body.config,
        });
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      case 'list_groups': {
        const groups = await listEvolutionGroupsForTenant(user.id);
        sendJson(res, 200, { ok: true, groups });
        return;
      }

      case 'run_daily': {
        const result = await buildAndSendDailySummaryForTenant(user.id, { force: true });
        if (!result.sent) throw new HttpError(400, result.skippedReason || 'Não foi possível enviar o resumo diário.');
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      case 'run_weekly': {
        const result = await buildAndSendWeeklyReportForTenant(user.id, { force: true });
        if (!result.sent) throw new HttpError(400, result.skippedReason || 'Não foi possível enviar o relatório semanal.');
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      case 'run_monthly': {
        const result = await buildAndSendMonthlyReportForTenant(user.id, { force: true });
        if (!result.sent) throw new HttpError(400, result.skippedReason || 'Não foi possível enviar o relatório mensal.');
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      case 'run_reminders': {
        const result = await runInstallmentRemindersForTenant(user.id, { forceIgnoreWindow: true });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      default:
        throw new HttpError(400, 'Acao invalida.');
    }
  } catch (err) {
    handleApiError(res, err);
  }
}

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { encryptJson, decryptJson } from '../_lib/crypto.js';
import {
  maskWebhookUrlSecret,
  registerSicrediWebhook,
  resolveSicrediCredentials,
  testSicrediConnection,
} from '../_lib/providers/sicrediPix.js';
import type { PaymentGatewayRow, SicrediSecrets } from '../_lib/providers/types.js';
import { isDirectBordaWebhookUrl, resolveDirectBordaWebhookUrl } from '../_lib/reconcilePix.js';
import {
  getSupabaseAdmin,
  handleApiError,
  HttpError,
  readJsonBody,
  requireAuthenticatedUser,
  sendJson,
} from '../_lib/supabaseAdmin.js';

function buildSafeConfigResponse(row: PaymentGatewayRow | null) {
  const creds = resolveSicrediCredentials(row);
  return {
    configured: Boolean(creds.clientId && creds.clientSecret && creds.certPem && creds.keyPem && (row?.pix_key || process.env.SICREDI_PIX_KEY)),
    gateway: row
      ? {
          id: row.id,
          provider: row.provider,
          environment: row.environment,
          display_name: row.display_name,
          pix_key: row.pix_key,
          cooperativa: row.cooperativa,
          conta: row.conta,
          webhook_url: row.webhook_url,
          webhook_registered_at: row.webhook_registered_at,
          is_active: row.is_active,
          last_tested_at: row.last_tested_at,
          last_test_status: row.last_test_status,
          last_test_message: row.last_test_message,
          updated_at: row.updated_at,
        }
      : null,
    credentialsStatus: {
      hasClientId: Boolean(creds.clientId),
      hasClientSecret: Boolean(creds.clientSecret),
      hasCertPem: Boolean(creds.certPem),
      hasKeyPem: Boolean(creds.keyPem),
      hasCaPem: Boolean(creds.caPem),
      usingEnvFallback:
        creds.sources.hasEnvClientId ||
        creds.sources.hasEnvClientSecret ||
        creds.sources.hasEnvCertPem ||
        creds.sources.hasEnvKeyPem,
      envPixKey: process.env.SICREDI_PIX_KEY || null,
    },
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const user = await requireAuthenticatedUser(req);
    const admin = getSupabaseAdmin();

    const { data: existingRow, error: fetchErr } = await admin
      .from('payment_gateways')
      .select('*')
      .eq('user_id', user.id)
      .eq('provider', 'sicredi_pix')
      .maybeSingle();

    if (fetchErr) {
      throw new HttpError(500, `Erro ao consultar gateway: ${fetchErr.message}`);
    }

    if (req.method === 'GET') {
      sendJson(res, 200, buildSafeConfigResponse(existingRow as PaymentGatewayRow | null));
      return;
    }

    if (req.method !== 'POST') {
      throw new HttpError(405, 'Metodo nao permitido.');
    }

    const body = readJsonBody<{
      action?: 'save' | 'test' | 'register_webhook';
      environment?: 'production' | 'sandbox';
      display_name?: string;
      pix_key?: string;
      cooperativa?: string;
      conta?: string;
      is_active?: boolean;
      clientId?: string;
      clientSecret?: string;
      certPem?: string;
      keyPem?: string;
      caPem?: string;
      webhookUrl?: string;
    }>(req);

    const action = body.action || 'save';

    if (action === 'save') {
      const currentSecrets = existingRow?.secrets_encrypted
        ? decryptJson<SicrediSecrets>(existingRow.secrets_encrypted) || {}
        : {};

      const nextSecrets: SicrediSecrets = { ...currentSecrets };
      if (body.clientId?.trim()) nextSecrets.clientId = body.clientId.trim();
      if (body.clientSecret?.trim()) nextSecrets.clientSecret = body.clientSecret.trim();
      if (body.certPem?.trim()) nextSecrets.certPem = body.certPem.trim();
      if (body.keyPem?.trim()) nextSecrets.keyPem = body.keyPem.trim();
      if (body.caPem?.trim()) nextSecrets.caPem = body.caPem.trim();

      const hasAnyDbSecret = Object.values(nextSecrets).some((v) => typeof v === 'string' && v.trim().length > 0);
      const secretsEncrypted = hasAnyDbSecret ? encryptJson(nextSecrets) : existingRow?.secrets_encrypted || null;

      const payload = {
        user_id: user.id,
        provider: 'sicredi_pix' as const,
        environment: body.environment === 'sandbox' ? 'sandbox' : existingRow?.environment || 'production',
        display_name: body.display_name?.trim() || existingRow?.display_name || 'Sicredi Pix Oficial',
        pix_key: body.pix_key !== undefined ? body.pix_key.trim() : existingRow?.pix_key || process.env.SICREDI_PIX_KEY || null,
        cooperativa: body.cooperativa !== undefined ? body.cooperativa.trim() : existingRow?.cooperativa || null,
        conta: body.conta !== undefined ? body.conta.trim() : existingRow?.conta || null,
        is_active: body.is_active !== undefined ? Boolean(body.is_active) : existingRow?.is_active ?? true,
        secrets_encrypted: secretsEncrypted,
      };

      const { data: saved, error: saveErr } = await admin
        .from('payment_gateways')
        .upsert(payload, { onConflict: 'user_id,provider' })
        .select('*')
        .single();

      if (saveErr) {
        throw new HttpError(500, `Erro ao salvar configuracao Sicredi: ${saveErr.message}`);
      }

      sendJson(res, 200, {
        ok: true,
        ...buildSafeConfigResponse(saved as PaymentGatewayRow),
      });
      return;
    }

    const row = existingRow as PaymentGatewayRow | null;
    const effectiveGateway: PaymentGatewayRow | null = row
      ? { ...row, pix_key: row.pix_key || process.env.SICREDI_PIX_KEY || null }
      : process.env.SICREDI_PIX_KEY
        ? ({
            id: 'env-default',
            user_id: user.id,
            provider: 'sicredi_pix',
            environment: 'production',
            display_name: 'Sicredi Pix (Env)',
            pix_key: process.env.SICREDI_PIX_KEY,
            cooperativa: null,
            conta: null,
            webhook_url: null,
            webhook_registered_at: null,
            is_active: true,
            secrets_encrypted: null,
            last_tested_at: null,
            last_test_status: null,
            last_test_message: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
        : null;

    if (action === 'test') {
      try {
        const result = await testSicrediConnection(effectiveGateway);
        const expected = resolveDirectBordaWebhookUrl();
        const webhookMatchesDirect = isDirectBordaWebhookUrl(result.webhookConfiguredUrl, expected.baseUrl);
        const maskedConfigured = maskWebhookUrlSecret(result.webhookConfiguredUrl);
        if (row) {
          await admin
            .from('payment_gateways')
            .update({
              last_tested_at: new Date().toISOString(),
              last_test_status: 'success',
              last_test_message: result.message,
            })
            .eq('id', row.id);
        }
        sendJson(res, 200, {
          ...result,
          webhookConfiguredUrl: maskedConfigured,
          webhookMatchesDirect,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erro desconhecido no teste Sicredi';
        if (row) {
          await admin
            .from('payment_gateways')
            .update({
              last_tested_at: new Date().toISOString(),
              last_test_status: 'error',
              last_test_message: msg,
            })
            .eq('id', row.id);
        }
        throw new HttpError(400, msg);
      }
      return;
    }

    if (action === 'register_webhook') {
      if (!effectiveGateway?.pix_key) {
        throw new HttpError(400, 'Informe e salve a Chave Pix antes de registrar o webhook.');
      }
      const { finalUrl: finalWebhookUrl, maskedUrl } = resolveDirectBordaWebhookUrl(body.webhookUrl);

      const resp = await registerSicrediWebhook(effectiveGateway, finalWebhookUrl);
      const nowIso = new Date().toISOString();
      if (effectiveGateway.pix_key) {
        await admin
          .from('payment_gateways')
          .update({
            webhook_url: maskedUrl,
            webhook_registered_at: nowIso,
            last_tested_at: nowIso,
            last_test_status: 'success',
            last_test_message: 'Webhook direto BORDA-AI registrado no Sicredi.',
          })
          .eq('provider', 'sicredi_pix')
          .eq('pix_key', effectiveGateway.pix_key);
      } else if (row) {
        await admin
          .from('payment_gateways')
          .update({
            webhook_url: maskedUrl,
            webhook_registered_at: nowIso,
          })
          .eq('id', row.id);
      }

      sendJson(res, 200, {
        ok: true,
        webhookUrl: maskedUrl,
        sicrediResponse: resp,
      });
      return;
    }

    throw new HttpError(400, `Acao desconhecida: ${action}`);
  } catch (err) {
    handleApiError(res, err);
  }
}

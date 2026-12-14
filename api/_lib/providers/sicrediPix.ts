import https from 'https';
import tls from 'tls';
import { decryptJson } from '../crypto.js';
import type {
  ConsultChargeResult,
  CreateChargeInput,
  CreateChargeResult,
  GatewayEnvironment,
  PaymentGatewayRow,
  ReceivedPixItem,
  SicrediSecrets,
} from './types.js';

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedToken>();

function normalizePem(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('base64:')) {
    return Buffer.from(trimmed.slice(7).trim(), 'base64').toString('utf8');
  }
  return trimmed.replace(/\\n/g, '\n');
}

function fromEnvPem(pemVar: string | undefined, b64Var: string | undefined): string | undefined {
  if (b64Var && b64Var.trim()) {
    return Buffer.from(b64Var.trim(), 'base64').toString('utf8');
  }
  return normalizePem(pemVar);
}

export function resolveSicrediCredentials(gateway?: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null): {
  clientId: string;
  clientSecret: string;
  certPem: string;
  keyPem: string;
  caPem?: string;
  environment: GatewayEnvironment;
  cacheKey: string;
  sources: {
    hasDbClientId: boolean;
    hasDbClientSecret: boolean;
    hasDbCertPem: boolean;
    hasDbKeyPem: boolean;
    hasDbCaPem: boolean;
    hasEnvClientId: boolean;
    hasEnvClientSecret: boolean;
    hasEnvCertPem: boolean;
    hasEnvKeyPem: boolean;
    hasEnvCaPem: boolean;
  };
} {
  const dbSecrets = decryptJson<SicrediSecrets>(gateway?.secrets_encrypted) || {};
  const envClientId = process.env.SICREDI_CLIENT_ID?.trim();
  const envClientSecret = process.env.SICREDI_CLIENT_SECRET?.trim();
  const envCert = fromEnvPem(process.env.SICREDI_CERT_PEM, process.env.SICREDI_CERT_B64);
  const envKey = fromEnvPem(process.env.SICREDI_KEY_PEM, process.env.SICREDI_KEY_B64);
  const envCa = fromEnvPem(process.env.SICREDI_CA_PEM, process.env.SICREDI_CA_B64);

  const clientId = (dbSecrets.clientId || envClientId || '').trim();
  const clientSecret = (dbSecrets.clientSecret || envClientSecret || '').trim();
  const certPem = normalizePem(dbSecrets.certPem) || envCert || '';
  const keyPem = normalizePem(dbSecrets.keyPem) || envKey || '';
  const caPem = normalizePem(dbSecrets.caPem) || envCa;
  const environment: GatewayEnvironment = gateway?.environment === 'sandbox' ? 'sandbox' : 'production';

  return {
    clientId,
    clientSecret,
    certPem,
    keyPem,
    caPem,
    environment,
    cacheKey: `${gateway?.id || 'env'}:${environment}:${clientId}`,
    sources: {
      hasDbClientId: Boolean(dbSecrets.clientId),
      hasDbClientSecret: Boolean(dbSecrets.clientSecret),
      hasDbCertPem: Boolean(dbSecrets.certPem),
      hasDbKeyPem: Boolean(dbSecrets.keyPem),
      hasDbCaPem: Boolean(dbSecrets.caPem),
      hasEnvClientId: Boolean(envClientId),
      hasEnvClientSecret: Boolean(envClientSecret),
      hasEnvCertPem: Boolean(envCert),
      hasEnvKeyPem: Boolean(envKey),
      hasEnvCaPem: Boolean(envCa),
    },
  };
}

function getBaseHost(env: GatewayEnvironment): string {
  return env === 'sandbox' ? 'api-pix-h.sicredi.com.br' : 'api-pix.sicredi.com.br';
}

function mTLSRequest(options: {
  host: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  headers?: Record<string, string>;
  body?: string;
  certPem: string;
  keyPem: string;
  caPem?: string;
}): Promise<{ status: number; data: unknown; rawText: string }> {
  return new Promise((resolve, reject) => {
    const caList = options.caPem ? [...tls.rootCertificates, options.caPem] : undefined;
    const req = https.request(
      {
        hostname: options.host,
        port: 443,
        path: options.path,
        method: options.method,
        cert: options.certPem,
        key: options.keyPem,
        ca: caList,
        headers: options.headers,
        timeout: 20000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = rawText;
          try {
            parsed = rawText ? JSON.parse(rawText) : {};
          } catch {
            // Keep raw text when response is non-JSON
          }
          resolve({ status: res.statusCode || 0, data: parsed, rawText });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Timeout na comunicacao mTLS com Sicredi Pix.'));
    });
    req.on('error', (err) => reject(err));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function getAccessToken(gateway?: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null): Promise<{
  accessToken: string;
  host: string;
  certPem: string;
  keyPem: string;
  caPem?: string;
}> {
  const creds = resolveSicrediCredentials(gateway);
  if (!creds.clientId || !creds.clientSecret || !creds.certPem || !creds.keyPem) {
    throw new Error('Credenciais Sicredi incompletas (clientId, clientSecret, certPem e keyPem sao obrigatorios).');
  }

  const host = getBaseHost(creds.environment);
  const now = Date.now();
  const cached = tokenCache.get(creds.cacheKey);
  if (cached && cached.expiresAtMs > now + 10_000) {
    return {
      accessToken: cached.accessToken,
      host,
      certPem: creds.certPem,
      keyPem: creds.keyPem,
      caPem: creds.caPem,
    };
  }

  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`, 'utf8').toString('base64');
  const formBody = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: 'cob.write cob.read pix.read webhook.read webhook.write',
  }).toString();

  const resp = await mTLSRequest({
    host,
    path: '/oauth/token',
    method: 'POST',
    certPem: creds.certPem,
    keyPem: creds.keyPem,
    caPem: creds.caPem,
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(formBody)),
    },
    body: formBody,
  });

  const payload = resp.data as Record<string, unknown>;
  if (resp.status < 200 || resp.status >= 300 || !payload?.access_token) {
    throw new Error(
      `Falha OAuth2 Sicredi (${resp.status}): ${typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)}`
    );
  }

  const ttlSeconds = Number(payload.expires_in) || 300;
  // Cache <= 240s to avoid Sicredi IP throttling
  const cacheMs = Math.min(Math.max((ttlSeconds - 60) * 1000, 60_000), 240_000);
  const accessToken = String(payload.access_token);

  tokenCache.set(creds.cacheKey, {
    accessToken,
    expiresAtMs: now + cacheMs,
  });

  return {
    accessToken,
    host,
    certPem: creds.certPem,
    keyPem: creds.keyPem,
    caPem: creds.caPem,
  };
}

export function maskWebhookUrlSecret(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.replace(/(secret=)[^&]+/gi, '$1***');
}

export async function getSicrediWebhook(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted' | 'pix_key'> | null
): Promise<{ configured: boolean; webhookUrl: string | null; status: number }> {
  const pixKey = gateway?.pix_key?.trim();
  if (!pixKey) {
    return { configured: false, webhookUrl: null, status: 0 };
  }

  const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
  const whResp = await mTLSRequest({
    host,
    path: `/api/v2/webhook/${encodeURIComponent(pixKey)}`,
    method: 'GET',
    certPem,
    keyPem,
    caPem,
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (whResp.status === 200 && typeof whResp.data === 'object' && whResp.data !== null) {
    const url = (whResp.data as Record<string, unknown>).webhookUrl;
    const webhookUrl = typeof url === 'string' && url.trim() ? url.trim() : null;
    return { configured: Boolean(webhookUrl), webhookUrl, status: whResp.status };
  }

  if (whResp.status === 404) {
    return { configured: false, webhookUrl: null, status: 404 };
  }

  return { configured: false, webhookUrl: null, status: whResp.status };
}

export async function testSicrediConnection(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted' | 'pix_key'> | null
): Promise<{ ok: boolean; message: string; webhookConfiguredUrl?: string | null }> {
  await getAccessToken(gateway);
  let webhookConfiguredUrl: string | null = null;

  if (gateway?.pix_key) {
    const wh = await getSicrediWebhook(gateway);
    webhookConfiguredUrl = wh.webhookUrl;
  }

  return {
    ok: true,
    message: 'Handshake mTLS e OAuth2 Sicredi autenticados com sucesso.',
    webhookConfiguredUrl,
  };
}

export async function createSicrediImmediateCharge(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null,
  input: CreateChargeInput
): Promise<CreateChargeResult> {
  const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
  const expiracao = input.expirationSeconds ?? 3600;

  const payload = {
    calendario: { expiracao },
    valor: {
      original: input.amount.toFixed(2),
      modalidadeAlteracao: 0,
    },
    chave: input.pixKey,
    solicitacaoPagador: input.description.slice(0, 140),
    ...(input.infoAdicionais?.length ? { infoAdicionais: input.infoAdicionais.slice(0, 10) } : {}),
  };

  const body = JSON.stringify(payload);
  const resp = await mTLSRequest({
    host,
    path: `/api/v3/cob/${encodeURIComponent(input.txid)}`,
    method: 'PUT',
    certPem,
    keyPem,
    caPem,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
    },
    body,
  });

  const data = resp.data as Record<string, unknown>;
  if (resp.status < 200 || resp.status >= 300 || !data?.pixCopiaECola) {
    throw new Error(
      `Erro ao criar cobranca Sicredi (${resp.status}): ${typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)}`
    );
  }

  const cal = (data.calendario || {}) as Record<string, unknown>;
  const criacao = cal.criacao ? new Date(String(cal.criacao)) : new Date();
  const expSec = Number(cal.expiracao || expiracao);
  const expiresAt = new Date(criacao.getTime() + expSec * 1000).toISOString();

  return {
    txid: String(data.txid || input.txid),
    status: String(data.status || 'ATIVA'),
    pixCopiaECola: String(data.pixCopiaECola),
    location: typeof data.location === 'string' ? data.location : null,
    expiresAt,
    raw: data,
  };
}

export async function getSicrediCharge(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null,
  txid: string
): Promise<ConsultChargeResult> {
  const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
  const resp = await mTLSRequest({
    host,
    path: `/api/v3/cob/${encodeURIComponent(txid)}`,
    method: 'GET',
    certPem,
    keyPem,
    caPem,
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const data = resp.data as Record<string, unknown>;
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Erro ao consultar cobranca Sicredi (${resp.status}): ${typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)}`
    );
  }

  const pixArr = Array.isArray(data.pix) ? (data.pix as Array<Record<string, unknown>>) : [];
  const firstPix = pixArr[0];
  const pagador = (firstPix?.pagador || {}) as Record<string, unknown>;
  const status = String(data.status || 'ATIVA');
  const paid = status === 'CONCLUIDA' || Boolean(firstPix?.endToEndId);

  return {
    txid: String(data.txid || txid),
    status,
    pixCopiaECola: typeof data.pixCopiaECola === 'string' ? data.pixCopiaECola : null,
    location: typeof data.location === 'string' ? data.location : null,
    paid,
    e2eid: firstPix?.endToEndId ? String(firstPix.endToEndId) : null,
    paidAt: firstPix?.horario ? String(firstPix.horario) : null,
    paidAmount: firstPix?.valor ? Number(firstPix.valor) : null,
    payerName: pagador?.nome ? String(pagador.nome) : null,
    payerDocument: pagador?.cpf ? String(pagador.cpf) : pagador?.cnpj ? String(pagador.cnpj) : null,
    raw: data,
  };
}

function dedupeReceivedPix(items: ReceivedPixItem[]): ReceivedPixItem[] {
  const seen = new Set<string>();
  const out: ReceivedPixItem[] = [];
  for (const item of items) {
    if (!item) continue;
    const key = item.endToEndId || item.txid || '';
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(item);
  }
  return out;
}

export async function listSicrediReceivedPix(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null,
  inicioIso: string,
  fimIso: string
): Promise<ReceivedPixItem[]> {
  const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
  const allItems: ReceivedPixItem[] = [];
  const maxPageIndex = 24;

  for (let page = 0; page <= maxPageIndex; page++) {
    const query = new URLSearchParams({
      inicio: inicioIso,
      fim: fimIso,
      'paginacao.paginaAtual': String(page),
      'paginacao.itensPorPagina': '100',
    }).toString();

    const resp = await mTLSRequest({
      host,
      path: `/api/v2/pix?${query}`,
      method: 'GET',
      certPem,
      keyPem,
      caPem,
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    const data = resp.data as Record<string, unknown>;
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(
        `Erro ao listar Pix recebidos Sicredi (${resp.status}): ${typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)}`
      );
    }

    const pageItems = Array.isArray(data.pix) ? (data.pix as ReceivedPixItem[]) : [];
    allItems.push(...pageItems);

    const params = (data.parametros || {}) as Record<string, unknown>;
    const paginacao = (params.paginacao || {}) as Record<string, unknown>;
    const totalPages = Number(paginacao.quantidadeDePaginas || 1);
    if (!Number.isFinite(totalPages) || page >= Math.min(totalPages - 1, maxPageIndex) || pageItems.length === 0) {
      break;
    }
  }

  return dedupeReceivedPix(allItems);
}

export async function listSicrediReceivedPixChunked(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null,
  hoursBack: number,
  nowMs: number = Date.now()
): Promise<ReceivedPixItem[]> {
  const clampedHours = Math.min(Math.max(Number(hoursBack) || 24, 1), 168);
  const maxChunkMs = 72 * 3600 * 1000;
  const startMs = nowMs - clampedHours * 3600 * 1000;
  const collected: ReceivedPixItem[] = [];

  for (let cursor = startMs; cursor < nowMs; cursor += maxChunkMs) {
    const chunkEnd = Math.min(cursor + maxChunkMs, nowMs);
    const items = await listSicrediReceivedPix(
      gateway,
      new Date(cursor).toISOString(),
      new Date(chunkEnd).toISOString()
    );
    collected.push(...items);
  }

  return dedupeReceivedPix(collected);
}

export async function registerSicrediWebhook(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted' | 'pix_key'> | null,
  webhookUrl: string
): Promise<Record<string, unknown>> {
  if (!gateway?.pix_key) {
    throw new Error('Chave Pix nao configurada para registrar webhook.');
  }
  const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
  const body = JSON.stringify({ webhookUrl });

  const resp = await mTLSRequest({
    host,
    path: `/api/v2/webhook/${encodeURIComponent(gateway.pix_key)}`,
    method: 'PUT',
    certPem,
    keyPem,
    caPem,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
    },
    body,
  });

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `Erro ao registrar webhook Sicredi (${resp.status}): ${typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)}`
    );
  }

  return (typeof resp.data === 'object' && resp.data !== null ? resp.data : { ok: true }) as Record<string, unknown>;
}

/**
 * Cancela uma cobrança imediata ativa na API Pix do Sicredi (PATCH /api/v2/cob/{txid})
 * marcando-a como REMOVIDA_PELO_USUARIO_RECEBEDOR para evitar múltiplas cobranças abertas
 * quando o pedido já foi quitado por outro txid ou manualmente.
 */
export async function cancelSicrediCharge(
  gateway: Pick<PaymentGatewayRow, 'id' | 'environment' | 'secrets_encrypted'> | null,
  txid: string
): Promise<boolean> {
  try {
    const { accessToken, host, certPem, keyPem, caPem } = await getAccessToken(gateway);
    const body = JSON.stringify({ status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' });
    const resp = await mTLSRequest({
      host,
      path: `/api/v2/cob/${encodeURIComponent(txid)}`,
      method: 'PATCH',
      certPem,
      keyPem,
      caPem,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      },
      body,
    });
    return resp.status >= 200 && resp.status < 300;
  } catch (err) {
    console.warn(`[sicrediPix] Falha ao cancelar cobranca antiga (${txid}):`, err);
    return false;
  }
}

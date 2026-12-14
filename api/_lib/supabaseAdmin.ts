import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import type { VercelRequest, VercelResponse } from '@vercel/node';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let cachedAdmin: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdmin) return cachedAdmin;
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new HttpError(500, 'SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY nao configuradas no servidor.');
  }
  cachedAdmin = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedAdmin;
}

export async function requireAuthenticatedUser(req: VercelRequest): Promise<User> {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw || !raw.toLowerCase().startsWith('bearer ')) {
    throw new HttpError(401, 'Token de autenticacao ausente.');
  }
  const token = raw.slice(7).trim();
  if (!token) {
    throw new HttpError(401, 'Token de autenticacao vazio.');
  }
  const admin = getSupabaseAdmin();
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) {
    throw new HttpError(401, 'Sessao invalida ou expirada.');
  }
  return data.user;
}

export function sendJson(res: VercelResponse, status: number, body: unknown): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).json(body);
}

export function handleApiError(res: VercelResponse, err: unknown): void {
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Erro interno inesperado.';
  console.error('[api/pix] Error:', message);
  sendJson(res, 500, { error: message });
}

export function readJsonBody<T = Record<string, unknown>>(req: VercelRequest): T {
  if (!req.body) return {} as T;
  if (Buffer.isBuffer(req.body)) {
    const raw = req.body.toString('utf8').trim();
    return raw ? (JSON.parse(raw) as T) : ({} as T);
  }
  if (typeof req.body === 'string') {
    const raw = req.body.trim();
    return raw ? (JSON.parse(raw) as T) : ({} as T);
  }
  return req.body as T;
}

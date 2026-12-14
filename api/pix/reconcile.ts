import type { VercelRequest, VercelResponse } from '@vercel/node';
import { reconcilePixChargesCore } from '../_lib/reconcilePix.js';
import {
  handleApiError,
  HttpError,
  readJsonBody,
  requireAuthenticatedUser,
  sendJson,
} from '../_lib/supabaseAdmin.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method !== 'POST') {
      throw new HttpError(405, 'Metodo nao permitido.');
    }

    const user = await requireAuthenticatedUser(req);
    const body = readJsonBody<{
      hoursBack?: number;
      autoHealWebhook?: boolean;
      verifyOpenCharges?: boolean;
    }>(req);

    const hoursBack = Math.min(Math.max(Number(body.hoursBack) || 48, 1), 168);
    const report = await reconcilePixChargesCore({
      userId: user.id,
      hoursBack,
      autoHealWebhook: Boolean(body.autoHealWebhook),
      verifyStaleOpenChargesLimit: body.verifyOpenCharges === false ? 0 : 15,
    });

    sendJson(res, 200, report);
  } catch (err) {
    handleApiError(res, err);
  }
}

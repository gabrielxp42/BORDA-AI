import { handleSchedule } from '@vercel/schedules';
import { reconcilePixChargesCore } from '../_lib/reconcilePix.js';

export const POST = handleSchedule(async (metadata) => {
  const summary = await reconcilePixChargesCore({
    hoursBack: 24,
    autoHealWebhook: true,
    verifyStaleOpenChargesLimit: 10,
  });
  console.log('[pix-reconcile] Schedule run completed:', metadata.executionId, JSON.stringify(summary));
});

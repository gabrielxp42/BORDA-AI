import { handleSchedule } from '@vercel/schedules';
import { runGabiDailyScheduleAllTenants } from '../_lib/gabiExecutive.js';

export const POST = handleSchedule(async (metadata) => {
  const summary = await runGabiDailyScheduleAllTenants();
  console.log('[gabi-daily] Schedule run completed:', metadata.executionId, summary);
});

import { createApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './lib/db.js';
import { closeRedis } from './lib/redis.js';
import { seedDemoUsers } from './modules/auth.js';
import { checkRider, dispatchOrder, expireOffer } from './modules/dispatch.js';
import { sweepOffline } from './modules/locations.js';
import { startWorker } from './modules/queue.js';

export async function start() {
  await migrate();
  await seedDemoUsers();
  // API and worker share a process here. They only talk through Postgres and Redis, so they can be split later.
  const stopWorker = await startWorker({ DISPATCH: dispatchOrder, OFFER_TIMEOUT: expireOffer, RIDER_CHECK: checkRider });
  const sweeper = setInterval(() => sweepOffline().catch((e) => console.warn('sweep failed:', e.message)), 5000);
  const server = createApp().listen(config.PORT, () => console.log(`listening on ${config.PORT}`));

  return async () => {
    clearInterval(sweeper);
    server.close();
    server.closeAllConnections();
    await stopWorker();
    await pool.end();
    closeRedis();
  };
}

if (process.argv[1]?.match(/server\.(js|ts)$/)) {
  const stop = await start();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => stop().then(() => process.exit(0)));
}

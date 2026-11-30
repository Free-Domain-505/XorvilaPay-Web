import 'dotenv/config';
import { ensureDefaultMerchantAndSeed, getDb } from '../database/db.ts';
import { getWorkerSupervisor } from './backgroundWorkers.ts';
import { logStructured } from '../utils/logger.ts';

async function main() {
  const db = getDb();
  await ensureDefaultMerchantAndSeed(db);
  const supervisor = getWorkerSupervisor();
  supervisor.startAll();

  const shutdown = (signal: string) => {
    logStructured('info', 'worker-runner', `Received ${signal}; shutting down workers gracefully`);
    supervisor.stopAll();
    db.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logStructured('error', 'worker-runner', 'Fatal worker startup failure', { error: err?.message });
  process.exit(1);
});

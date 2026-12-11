import 'dotenv/config';
import path from 'node:path';
import { createApp } from './src/server/app.ts';
import { isPersistentSessionSecretConfigured } from './src/server/auth.ts';
import { createDatabase, seedSampleBusinessData } from './src/server/db.ts';

const PORT = Number(process.env.PORT || 8000);
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data', 'ledgerops.db');

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd && !isPersistentSessionSecretConfigured()) {
    console.warn(
      'Warning: SESSION_SECRET is unset or shorter than 16 characters; using an ephemeral signing key.',
    );
  }

  const db = await createDatabase({
    dbPath: DB_PATH,
    databaseUrl: process.env.DATABASE_URL,
  });

  const shouldSeedDemo = process.env.SEED_DEMO_DATA
    ? process.env.SEED_DEMO_DATA === 'true'
    : !isProd;
  if (shouldSeedDemo) {
    await seedSampleBusinessData(db);
  }

  const app = createApp(db);

  app.get('/', (_req, res) => {
    res.json({
      service: 'LedgerOps API',
      status: 'ok',
      database: db.dialect,
    });
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`LedgerOps API (${db.dialect}) listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}. Closing API server and database connections...`);
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start LedgerOps API server:', err);
  process.exit(1);
});

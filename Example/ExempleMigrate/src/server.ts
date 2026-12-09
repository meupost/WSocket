import express from 'express';
import fs from 'fs';
import { config, authFolderForKey } from './config';
import { instancesRouter, authMiddleware } from './routes/instances';
import { getOrCreateInstance, updateInstance } from './store/instance-store';
import { startSock } from './services/whatsapp';

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(authMiddleware);

app.use('/instances', instancesRouter);

app.get('/', (_req, res) => {
  res.json({
    name: 'ExempleMigrate',
    docs: 'Veja README.md',
    endpoints: {
      connect: 'POST /instances/connect',
      migrate: 'POST /instances/migrate',
      status: 'POST /instances/status',
      events: 'GET /instances/events?key=demo',
      health: 'GET /instances/health',
    },
  });
});

async function bootstrap(): Promise<void> {
  const key = config.instanceKey;
  getOrCreateInstance(key);

  const dbPath = `${authFolderForKey(key)}/db.sqlite`;
  const hasSession = fs.existsSync(dbPath);

  if (hasSession) {
    console.log(`[bootstrap] Sessão encontrada em ${dbPath} — iniciando socket...`);
    try {
      await startSock(key);
      console.log('[bootstrap] Socket iniciado. Aguardando connection.update...');
    } catch (error) {
      console.error('[bootstrap] Falha ao iniciar socket:', error);
    }
  } else {
    console.log(`[bootstrap] Sem sessão em ${dbPath}`);
    console.log(`[bootstrap] Use POST /instances/connect (QR) ou POST /instances/migrate (extensão)`);
    updateInstance(key, { status: 'DISCONNECTED' });
  }

  app.listen(config.port, () => {
    console.log(`ExempleMigrate rodando em http://localhost:${config.port}`);
    console.log(`INSTANCE_KEY=${key}`);
    console.log(`Eventos SSE: GET http://localhost:${config.port}/instances/events?key=${key}`);
  });
}

bootstrap().catch((error) => {
  console.error('Falha fatal no bootstrap:', error);
  process.exit(1);
});

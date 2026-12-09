import { timingSafeEqual } from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { config, INSTANCE_KEY_PATTERN } from '../config';
import { eventBus } from '../events/emitter';
import { getOrCreateInstance, listInstances, updateInstance } from '../store/instance-store';
import { migrateWaWebSession } from '../services/wa-import/migrate';
import { removeSession, sessions, startSock } from '../services/whatsapp';
import type { ApiResponse, ConnectBody, MigrateWaWebBody } from '../types';

function assertKey(key: string | undefined, res: Response): key is string {
  if (!key || !INSTANCE_KEY_PATTERN.test(key)) {
    res.status(400).json({
      error: true,
      message: 'Informe { "key": "..." } no corpo, com até 64 letras, números, "_" ou "-"',
    } satisfies ApiResponse);
    return false;
  }
  return true;
}

export const instancesRouter = Router();

instancesRouter.post('/status', (req, res) => {
  const { key } = req.body as { key?: string };
  if (!assertKey(key, res)) return;
  const snap = getOrCreateInstance(key);
  res.json({ error: false, retorno: snap } satisfies ApiResponse);
});

instancesRouter.post('/list', (_req, res) => {
  res.json({ error: false, retorno: listInstances() } satisfies ApiResponse);
});

instancesRouter.post('/connect', async (req, res) => {
  try {
    const { key, ignoreGroups = false } = req.body as ConnectBody;
    if (!assertKey(key, res)) return;

    updateInstance(key, { status: 'CONNECTING', online: false });
    await startSock(key, ignoreGroups);

    res.status(201).json({
      error: false,
      retorno: getOrCreateInstance(key),
    } satisfies ApiResponse);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha ao conectar';
    res.status(500).json({ error: true, message } satisfies ApiResponse);
  }
});

instancesRouter.post('/migrate', async (req, res) => {
  try {
    const body = req.body as MigrateWaWebBody;
    const { key, dump } = body;

    if (!assertKey(key, res)) return;
    if (!dump || typeof dump !== 'object') {
      res.status(400).json({
        error: true,
        message: 'Informe o dump wa-web no corpo (campo "dump")',
      } satisfies ApiResponse);
      return;
    }

    const result = await migrateWaWebSession(body);
    res.status(201).json({ error: false, retorno: result } satisfies ApiResponse);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha na migração wa-web';
    res.status(400).json({ error: true, message } satisfies ApiResponse);
  }
});

instancesRouter.post('/logout', async (req, res) => {
  try {
    const { key } = req.body as { key?: string };
    if (!assertKey(key, res)) return;
    await removeSession(key);
    res.json({ error: false, message: 'Sessão removida' } satisfies ApiResponse);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha ao remover sessão';
    res.status(500).json({ error: true, message } satisfies ApiResponse);
  }
});

/** Server-Sent Events — stream de connectionUpdate / qrCodeUpdate para debug. */
instancesRouter.get('/events', (req, res) => {
  const key = String(req.query.key || config.instanceKey);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const onEvent = (event: { key?: string; type: string }) => {
    if (event.key && event.key !== key) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  eventBus.on('event', onEvent);
  req.on('close', () => eventBus.off('event', onEvent));
});

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!config.apiToken) {
    res.status(503).json({ error: true, message: 'Defina API_TOKEN no .env para usar a API' } satisfies ApiResponse);
    return;
  }
  const header = req.headers.authorization || '';
  const token = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(config.apiToken);
  if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
    res.status(401).json({ error: true, message: 'Token inválido' } satisfies ApiResponse);
    return;
  }
  next();
}

/** Health + sessões ativas em memória. */
instancesRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    instanceKey: config.instanceKey,
    sessionsInMemory: sessions.length,
  });
});

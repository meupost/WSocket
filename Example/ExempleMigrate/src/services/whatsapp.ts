import fs from 'fs';
import pino from 'pino';
import NodeCache from 'node-cache';
import makeWASocket, {
  delay,
  DisconnectReason,
  jidNormalizedUser,
  useSQLiteAuthState,
  type WABrowserDescription,
} from 'Hineken';
import { Boom } from '@hapi/boom';
import { config, authFolderForKey } from '../config';
import { eventBus } from '../events/emitter';
import { getInstanceStatus, updateInstance } from '../store/instance-store';
import {
  buildConnectionUpdatePayload,
  mapDisconnectReason,
  mapReachoutToStatus,
  pairingHintForStatus,
  type ConnectionUpdatePartial,
} from './connection-update';
import type { InstanceStatus, WaSession } from '../types';

const logger = pino({ level: 'error' });
const qrCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });

export const sessions: WaSession[] = [];

export function getSession(key: string): WaSession {
  const session = sessions.find((s) => s.instanceKey === key);
  if (!session) throw new Error('ERR_WAPP_NOT_INITIALIZED');
  return session;
}

export async function closeSessionForMigrate(key: string): Promise<void> {
  const index = sessions.findIndex((s) => s.instanceKey === key);
  if (index === -1) return;
  try {
    sessions[index].ws.close();
  } catch {
    /* ignore */
  }
  sessions.splice(index, 1);
  await delay(500);
}

export async function removeSession(key: string): Promise<void> {
  const index = sessions.findIndex((s) => s.instanceKey === key);
  if (index !== -1) {
    try {
      sessions[index].ws.close();
    } catch {
      /* ignore */
    }
    sessions.splice(index, 1);
  }
  await delay(500);
  const folder = authFolderForKey(key);
  if (fs.existsSync(folder)) {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  updateInstance(key, {
    status: 'DISCONNECTED',
    online: false,
    qrCode: '',
    jid: '',
    lid: '',
    pairingCode: undefined,
    pairingHint: undefined,
  });
}

export async function waitForConnectionOpen(key: string, timeoutMs = 90_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const session = sessions.find((s) => s.instanceKey === key);
    if (session?.online) return;

    const status = getInstanceStatus(key);
    if (status === 'PASSKEY_REQUIRED' || status === 'WEB_COMPANION_ONLY') {
      throw new Error(pairingHintForStatus(status) || status);
    }
    await delay(500);
  }
  throw new Error('Timeout aguardando conexão após migração');
}

function jidFromSock(sock: WaSession): { jid: string; lid: string } {
  return {
    jid: jidNormalizedUser(sock.authState?.creds?.me?.id) || '',
    lid: jidNormalizedUser(sock.authState?.creds?.me?.lid) || '',
  };
}

function emitConnection(
  key: string,
  sock: WaSession,
  update: ConnectionUpdatePartial,
  status?: InstanceStatus,
  extra?: { pairingHint?: string; pairingCode?: string },
): void {
  const { jid, lid } = jidFromSock(sock);
  const payload = buildConnectionUpdatePayload({
    key,
    update,
    jid,
    lid,
    status,
    pairingHint: extra?.pairingHint ?? (status ? pairingHintForStatus(status) : undefined),
    pairingCode: extra?.pairingCode,
  });
  if (payload.connection_code === DisconnectReason.connectionReplaced) return;
  if (payload.disconnect_action === 'ignore') return;
  eventBus.emitEvent(payload);
}

export async function startSock(key: string, ignoreGroups = false): Promise<WaSession> {
  const folder = authFolderForKey(key);
  const { state, saveCreds } = await useSQLiteAuthState(folder);

  const sock = makeWASocket({
    version: config.waVersion,
    logger,
    auth: {
      creds: state.creds,
      keys: state.keys,
    },
    printQRInTerminal: false,
    browser: ['ExempleMigrate', 'Chrome', '131.0.0'] as WABrowserDescription,
    countryCode: 'BR',
    shouldIgnoreJid: ignoreGroups
      ? (jid) => Boolean(jid?.includes('@g.us') || jid?.includes('broadcast') || jid?.includes('newsletter'))
      : undefined,
  }) as WaSession;

  sock.instanceKey = key;
  sock.online = false;
  sock.ignoreGroups = ignoreGroups;

  sock.ev.process(async (events) => {
    if (events['connection.update']) {
      const update = events['connection.update'] as ConnectionUpdatePartial;
      const { connection, lastDisconnect, qr, reachoutTimeLock } = update;
      const qrAttempts = (qrCache.get<number>(key) ?? 0) as number;
      let mappedStatus: InstanceStatus | undefined;

      if (reachoutTimeLock) {
        const lockStatus = mapReachoutToStatus(reachoutTimeLock.enforcementType);
        if (lockStatus) {
          mappedStatus = lockStatus;
          updateInstance(key, {
            status: lockStatus,
            qrCode: '',
            online: false,
            pairingHint: pairingHintForStatus(lockStatus),
          });
        }
      }

      if (connection === 'connecting') {
        mappedStatus = 'CONNECTING';
        updateInstance(key, { status: 'CONNECTING', online: false });
      }

      if (qr !== undefined) {
        mappedStatus = 'QRCODE';
        sock.lastQr = qr;
        updateInstance(key, { status: 'QRCODE', qrCode: qr, online: false });
        eventBus.emitEvent({ type: 'qrCodeUpdate', key, qr });
        qrCache.set(key, qrAttempts + 1);

        if (qrAttempts > 5) {
          updateInstance(key, { status: 'DISCONNECTED', qrCode: '', online: false });
          return;
        }
      }

      if (connection === 'close') {
        const disconnect = mapDisconnectReason((lastDisconnect?.error as Boom)?.output?.statusCode);

        if (disconnect.action === 'ignore') return;

        if (disconnect.action === 'delete') {
          await delay(1000);
          await removeSession(key);
          mappedStatus = 'DISCONNECTED';
        } else if (disconnect.action === 'reconnect') {
          mappedStatus = 'RECONNECTING';
          updateInstance(key, { status: 'RECONNECTING', online: false });
          await startSock(key, ignoreGroups);
        }
      }

      if (connection === 'open') {
        qrCache.del(key);
        const index = sessions.findIndex((s) => s.instanceKey === key);
        if (index !== -1) sessions.splice(index, 1);

        sock.online = true;
        sock.lastQr = '';
        sessions.push(sock);

        const { jid, lid } = jidFromSock(sock);
        mappedStatus = 'ONLINE';
        updateInstance(key, {
          status: 'ONLINE',
          jid,
          lid,
          qrCode: '',
          online: true,
          pairingCode: undefined,
          pairingHint: undefined,
        });
      }

      emitConnection(key, sock, update, mappedStatus);
    }

    // ── Passkey / pareamento (Hineken) ──────────────────────────────
    if (events['pair.passkey.request']) {
      const hint = pairingHintForStatus('PASSKEY_REQUIRED');
      updateInstance(key, {
        status: 'PASSKEY_REQUIRED',
        qrCode: '',
        online: false,
        pairingHint: hint,
      });
      emitConnection(key, sock, { connection: 'connecting' }, 'PASSKEY_REQUIRED', { pairingHint: hint });
    }

    if (events['pair.passkey.confirmation']) {
      const hint = pairingHintForStatus('PAIRING');
      updateInstance(key, { status: 'PAIRING', pairingHint: hint });
      emitConnection(key, sock, { connection: 'connecting' }, 'PAIRING', { pairingHint: hint });
    }

    if (events['pair.passkey.error']) {
      const errMsg =
        (events['pair.passkey.error'] as { error?: { message?: string } })?.error?.message ||
        'Erro no pareamento passkey';
      const hint = pairingHintForStatus('PASSKEY_REQUIRED');
      updateInstance(key, {
        status: 'PASSKEY_REQUIRED',
        qrCode: '',
        online: false,
        pairingHint: hint,
      });
      emitConnection(
        key,
        sock,
        { connection: 'close', lastDisconnect: { error: new Error(errMsg) } },
        'PASSKEY_REQUIRED',
        { pairingHint: hint },
      );
    }

    if (events['creds.update']) {
      await saveCreds();
      const pairingCode = (events['creds.update'] as { pairingCode?: string }).pairingCode;
      if (pairingCode) {
        const hint = pairingHintForStatus('CODE_REQUIRED');
        updateInstance(key, {
          status: 'CODE_REQUIRED',
          pairingCode,
          pairingHint: hint,
        });
        emitConnection(
          key,
          sock,
          { connection: 'connecting' },
          'CODE_REQUIRED',
          { pairingHint: hint, pairingCode },
        );
      }
    }
  });

  return sock;
}

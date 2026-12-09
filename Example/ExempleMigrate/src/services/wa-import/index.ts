import path from 'path';
import { migrate, coerceBufferJson } from 'wa-store-migrate';
import { importSQLiteAuthState } from 'Hineken/lib/Utils/use-sqlLite';
import type { AuthenticationCreds, SignalDataSet } from 'Hineken';
import { authFolderForKey } from '../../config';

export type BaileysAuthSnapshot = {
  creds: AuthenticationCreds;
  keys: SignalDataSet;
};

/**
 * Baileys (wa-store-migrate) grava TC tokens como `tctoken`.
 * Hineken lê `contacts-tc-token` no envio de mensagens.
 */
export function toHinekenKeys(
  keys: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  if (!keys || typeof keys !== 'object') return {};
  const out = { ...keys };
  if (out.tctoken) {
    out['contacts-tc-token'] = { ...(out['contacts-tc-token'] || {}), ...out.tctoken };
    delete out.tctoken;
  }
  return out;
}

export function dumpToAuthState(waDump: Record<string, unknown>): BaileysAuthSnapshot {
  const device = waDump.device as Record<string, unknown> | undefined;
  if (!device?.noiseKey) {
    throw new Error('Dump inválido — conecte no WhatsApp Web antes de capturar');
  }

  const data = coerceBufferJson(waDump);
  const result = migrate({ from: 'wa-web', to: 'baileys', data }) as {
    data?: BaileysAuthSnapshot;
    losses?: ReadonlyArray<{ severity: string; domain: string }>;
  };

  if (!result.data?.creds) {
    const drop = result.losses?.filter((l) => l.severity === 'drop').map((l) => l.domain);
    const detail = drop?.length ? ` (domínios descartados: ${drop.join(', ')})` : '';
    throw new Error(`Falha na conversão wa-web → baileys${detail}`);
  }

  return {
    creds: result.data.creds as AuthenticationCreds,
    keys: toHinekenKeys(result.data.keys || {}) as SignalDataSet,
  };
}

export async function repairTcTokenKeys(folder: string): Promise<{ renamed: number }> {
  const fs = await import('fs');
  const dbPath = path.join(folder, 'db.sqlite');
  if (!fs.existsSync(dbPath)) return { renamed: 0 };

  const hinekenRoot = path.dirname(require.resolve('Hineken/package.json'));
  const sqlite3 = require(require.resolve('sqlite3', { paths: [hinekenRoot] }));
  const { open } = require(require.resolve('sqlite', { paths: [hinekenRoot] }));

  const db = await open({ filename: dbPath, driver: sqlite3.Database });
  try {
    const rows = (await db.all(
      "SELECT key, value FROM auth_data WHERE key LIKE 'tctoken-%'",
    )) as Array<{ key: string; value: string }>;

    for (const row of rows) {
      const newKey = row.key.replace(/^tctoken-/, 'contacts-tc-token-');
      await db.run('INSERT OR REPLACE INTO auth_data (key, value) VALUES (?, ?)', newKey, row.value);
      await db.run('DELETE FROM auth_data WHERE key = ?', row.key);
    }
    return { renamed: rows.length };
  } finally {
    await db.close();
  }
}

export async function importWaWebDump(
  instanceKey: string,
  waDump: Record<string, unknown>,
): Promise<BaileysAuthSnapshot> {
  const folder = authFolderForKey(instanceKey);
  const auth = dumpToAuthState(waDump);
  await importSQLiteAuthState(folder, auth);
  return auth;
}

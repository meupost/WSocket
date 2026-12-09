import { closeSessionForMigrate, startSock, waitForConnectionOpen } from '../whatsapp';
import { importWaWebDump, repairTcTokenKeys } from './index';
import { authFolderForKey } from '../../config';
import { getOrCreateInstance, updateInstance } from '../../store/instance-store';
import type { MigrateWaWebBody, MigrateWaWebResult } from '../../types';

/**
 * Pipeline completo de migração wa-web → SQLite → socket Hineken.
 *
 * 1. Fecha socket em memória (sem logout)
 * 2. Converte dump JSON via wa-store-migrate
 * 3. Grava creds/keys em db/{key}/db.sqlite
 * 4. Corrige chaves tctoken → contacts-tc-token
 * 5. Abre socket e aguarda `connection: open`
 */
export async function migrateWaWebSession(body: MigrateWaWebBody): Promise<MigrateWaWebResult> {
  const { key, dump, ignoreGroups = false } = body;
  getOrCreateInstance(key);

  await closeSessionForMigrate(key);
  updateInstance(key, { status: 'IMPORTING', qrCode: '', online: false });

  await importWaWebDump(key, dump);
  await repairTcTokenKeys(authFolderForKey(key));

  await startSock(key, ignoreGroups);
  await waitForConnectionOpen(key);

  const snap = getOrCreateInstance(key);
  return {
    key,
    status: snap.status,
    jid: snap.jid || undefined,
    lid: snap.lid || undefined,
    pairingCode: snap.pairingCode,
  };
}

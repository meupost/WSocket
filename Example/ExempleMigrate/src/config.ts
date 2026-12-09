import path from 'path';
import dotenv from 'dotenv';
import type { WAVersion } from 'Hineken';

dotenv.config();

function parseWaVersion(raw: string | undefined): WAVersion {
  const fallback: WAVersion = [2, 3000, 1035370989];
  if (!raw) return fallback;
  const parts = raw.split(',').map((n) => Number(n.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return fallback;
  return parts as WAVersion;
}

export const config = {
  port: Number(process.env.PORT) || 3000,
  instanceKey: process.env.INSTANCE_KEY || 'demo',
  authDir: path.resolve(process.env.AUTH_DIR || './db'),
  apiToken: process.env.API_TOKEN || '',
  waVersion: parseWaVersion(process.env.WA_VERSION),
} as const;

export const INSTANCE_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function authFolderForKey(key: string): string {
  const folder = path.resolve(config.authDir, key);
  if (!INSTANCE_KEY_PATTERN.test(key) || path.dirname(folder) !== config.authDir) {
    throw new Error(`Chave de instância inválida: ${key}`);
  }
  return folder;
}

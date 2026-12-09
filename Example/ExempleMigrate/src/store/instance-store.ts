import type { InstanceSnapshot, InstanceStatus } from '../types';

const store = new Map<string, InstanceSnapshot>();

function emptySnapshot(key: string): InstanceSnapshot {
  return {
    key,
    status: 'DISCONNECTED',
    jid: '',
    lid: '',
    qrCode: '',
    online: false,
    updatedAt: new Date().toISOString(),
  };
}

export function getOrCreateInstance(key: string): InstanceSnapshot {
  const existing = store.get(key);
  if (existing) return existing;
  const snap = emptySnapshot(key);
  store.set(key, snap);
  return snap;
}

export function updateInstance(
  key: string,
  patch: Partial<Omit<InstanceSnapshot, 'key'>>,
): InstanceSnapshot {
  const current = getOrCreateInstance(key);
  const next: InstanceSnapshot = {
    ...current,
    ...patch,
    key,
    updatedAt: new Date().toISOString(),
  };
  store.set(key, next);
  return next;
}

export function getInstanceStatus(key: string): InstanceStatus {
  return getOrCreateInstance(key).status;
}

export function listInstances(): InstanceSnapshot[] {
  return [...store.values()];
}

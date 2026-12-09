import type { WASocket } from 'Hineken';

/** Status da instância — espelha ApiUsavel `Instances.status`. */
export type InstanceStatus =
  | 'DISCONNECTED'
  | 'QRCODE'
  | 'ONLINE'
  | 'CONNECTING'
  | 'RECONNECTING'
  | 'IMPORTING'
  | 'PASSKEY_REQUIRED'
  | 'CODE_REQUIRED'
  | 'PAIRING'
  | 'WEB_COMPANION_ONLY';

export type DisconnectAction = 'reconnect' | 'logout' | 'ignore' | 'delete';

export interface DisconnectMapping {
  action: DisconnectAction;
  reason: string;
  code?: number;
}

/** Payload emitido em cada mudança de conexão (webhook / SSE / console). */
export interface ConnectionUpdateEventPayload {
  type: 'connectionUpdate';
  key: string;
  connection?: 'open' | 'connecting' | 'close';
  connection_code?: number;
  connection_reason?: string;
  disconnect_action?: DisconnectAction;
  status?: InstanceStatus;
  jid: string;
  lid: string;
  error?: string;
  qr?: string;
  isNewLogin?: boolean;
  reachoutTimeLock?: {
    isActive?: boolean;
    enforcementType?: string;
  };
  pairingHint?: string;
  pairingCode?: string;
}

export interface QrCodeUpdateEventPayload {
  type: 'qrCodeUpdate';
  key: string;
  qr: string;
}

export type AppEvent = ConnectionUpdateEventPayload | QrCodeUpdateEventPayload;

export interface ApiResponse<T = unknown> {
  error: boolean;
  message?: string;
  retorno?: T;
}

export interface InstanceSnapshot {
  key: string;
  status: InstanceStatus;
  jid: string;
  lid: string;
  qrCode: string;
  pairingCode?: string;
  pairingHint?: string;
  online: boolean;
  updatedAt: string;
}

export interface MigrateWaWebBody {
  key: string;
  dump: Record<string, unknown>;
  ignoreGroups?: boolean;
}

export interface MigrateWaWebResult {
  key: string;
  status: InstanceStatus;
  jid?: string;
  lid?: string;
  pairingCode?: string;
}

export interface ConnectBody {
  key: string;
  ignoreGroups?: boolean;
}

export type WaSession = WASocket & {
  instanceKey: string;
  online: boolean;
  lastQr?: string;
  ignoreGroups?: boolean;
};

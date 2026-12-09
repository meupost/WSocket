import { Boom } from '@hapi/boom';
import { DisconnectReason } from 'Hineken';
import type {
  ConnectionUpdateEventPayload,
  DisconnectAction,
  DisconnectMapping,
  InstanceStatus,
} from '../types';

export type ConnectionUpdatePartial = {
  connection?: 'open' | 'connecting' | 'close';
  lastDisconnect?: { error?: Error; date?: Date };
  qr?: string;
  isNewLogin?: boolean;
  reachoutTimeLock?: {
    isActive?: boolean;
    enforcementType?: string;
    timeEnforcementEnds?: Date;
  };
};

const WEB_COMPANION_ONLY = 'WEB_COMPANION_ONLY';

export function mapDisconnectReason(code?: number): DisconnectMapping {
  switch (code) {
    case DisconnectReason.loggedOut:
      return { action: 'delete', reason: 'loggedOut', code };
    case DisconnectReason.connectionReplaced:
      return { action: 'ignore', reason: 'connectionReplaced', code };
    case DisconnectReason.restartRequired:
      return { action: 'reconnect', reason: 'restartRequired', code };
    case DisconnectReason.forbidden:
      return { action: 'delete', reason: 'forbidden', code };
    case 402:
    case 405:
      return { action: 'delete', reason: 'policyRejected', code };
    case DisconnectReason.badSession:
      return { action: 'delete', reason: 'badSession', code };
    case DisconnectReason.multideviceMismatch:
      return { action: 'delete', reason: 'multideviceMismatch', code };
    case DisconnectReason.connectionClosed:
      return { action: 'reconnect', reason: 'connectionClosed', code };
    case DisconnectReason.connectionLost:
    case DisconnectReason.timedOut:
      return { action: 'reconnect', reason: 'connectionLost', code };
    case DisconnectReason.unavailableService:
      return { action: 'reconnect', reason: 'unavailableService', code };
    default:
      return { action: 'reconnect', reason: code ? `code_${code}` : 'unknown', code };
  }
}

export function mapReachoutToStatus(enforcementType?: string): InstanceStatus | null {
  if (enforcementType === WEB_COMPANION_ONLY) {
    return 'WEB_COMPANION_ONLY';
  }
  return null;
}

export function pairingHintForStatus(status: InstanceStatus): string | undefined {
  switch (status) {
    case 'PASSKEY_REQUIRED':
      return 'Conta exige passkey — conecte via WhatsApp Web com a extensão Conector';
    case 'CODE_REQUIRED':
      return 'Use o código de pareamento exibido no celular para vincular este dispositivo';
    case 'WEB_COMPANION_ONLY':
      return 'Esta conta só permite vincular via WhatsApp Web — use a extensão para migrar a sessão';
    case 'PAIRING':
      return 'Confirme o pareamento no celular';
    default:
      return undefined;
  }
}

export interface BuildConnectionUpdateParams {
  key: string;
  update: ConnectionUpdatePartial;
  jid?: string;
  lid?: string;
  status?: InstanceStatus;
  pairingHint?: string;
  pairingCode?: string;
}

export function buildConnectionUpdatePayload(
  params: BuildConnectionUpdateParams,
): ConnectionUpdateEventPayload {
  const { key, update, jid = '', lid = '', status, pairingHint, pairingCode } = params;
  const code = (update.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
  const disconnect = update.connection === 'close' ? mapDisconnectReason(code) : undefined;

  return {
    type: 'connectionUpdate',
    key,
    connection: update.connection,
    connection_code: code,
    connection_reason: disconnect?.reason,
    disconnect_action: disconnect?.action,
    status,
    jid,
    lid,
    error: (update.lastDisconnect?.error as Boom | undefined)?.message,
    qr: update.qr,
    isNewLogin: update.isNewLogin,
    reachoutTimeLock: update.reachoutTimeLock
      ? {
          isActive: update.reachoutTimeLock.isActive,
          enforcementType: update.reachoutTimeLock.enforcementType,
        }
      : undefined,
    pairingHint,
    pairingCode,
  };
}

export type { DisconnectAction };

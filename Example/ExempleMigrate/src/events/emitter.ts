import { EventEmitter } from 'events';
import type { AppEvent } from '../types';

class AppEventBus extends EventEmitter {
  emitEvent(event: AppEvent): void {
    this.emit('event', event);
    const label = event.type === 'connectionUpdate' ? event.status ?? event.connection : event.type;
    console.log(`[event] ${event.type} → ${label}`);
  }
}

export const eventBus = new AppEventBus();

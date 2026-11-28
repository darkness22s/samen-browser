import { EventEmitter } from 'node:events';
import type { CDPConnection, CDPEventHandler } from './connection.js';

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  browserContextId?: string;
  openerId?: string;
}

const DETACHED_EVENT = 'Target.detachedFromTarget';
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

/**
 * A flattened CDP session bound to one target. Commands and events are routed through the
 * shared connection with this session's id. Emits 'detached' (with a reason) once when the
 * target goes away; sends after that reject.
 */
export class CDPSession {
  readonly #connection: CDPConnection;
  readonly #id: string;
  readonly #events = new EventEmitter();
  readonly #onDetachedFromTarget: CDPEventHandler;
  #detached = false;

  constructor(connection: CDPConnection, id: string) {
    this.#connection = connection;
    this.#id = id;
    this.#onDetachedFromTarget = (params) => {
      if (params?.sessionId === id) this.#markDetached('target detached');
    };
    connection.on(DETACHED_EVENT, this.#onDetachedFromTarget);
    connection.on('disconnected', () => this.#markDetached('connection closed'));
  }

  get id(): string {
    return this.#id;
  }

  get detached(): boolean {
    return this.#detached;
  }

  send<T = any>(method: string, params: object = {}): Promise<T> {
    if (this.#detached) {
      return Promise.reject(new Error(`CDP session ${this.#id} is detached; cannot send ${method}`));
    }
    return this.#connection.send<T>(method, params, this.#id);
  }

  /** Subscribe to a CDP event for this session. 'detached' is a local session event. */
  on(method: string, handler: CDPEventHandler): this {
    if (method === 'detached') {
      this.#events.on(method, handler);
    } else {
      this.#connection.on(method, handler, this.#id);
    }
    return this;
  }

  off(method: string, handler: CDPEventHandler): this {
    if (method === 'detached') {
      this.#events.off(method, handler);
    } else {
      this.#connection.off(method, handler, this.#id);
    }
    return this;
  }

  /** Resolves with the params of the next occurrence of `method` for this session. */
  once(method: string, timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS): Promise<any> {
    return this.waitForEvent(method, () => true, timeoutMs);
  }

  waitForEvent(
    method: string,
    predicate: (params: any) => boolean = () => true,
    timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
  ): Promise<any> {
    if (this.#detached) {
      return Promise.reject(new Error(`CDP session ${this.#id} is detached; cannot wait for ${method}`));
    }
    return this.#connection.waitForEvent(method, predicate, this.#id, timeoutMs);
  }

  #markDetached(reason: string): void {
    if (this.#detached) return;
    this.#detached = true;
    this.#connection.off(DETACHED_EVENT, this.#onDetachedFromTarget);
    this.#events.emit('detached', reason);
  }
}

/** Attach to a page target with a flattened session. */
export async function attachToPage(connection: CDPConnection, targetId: string): Promise<CDPSession> {
  const { sessionId } = await connection.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  return connection.createSession(sessionId);
}

/** Returns the first target of type 'page'. Throws if there is none. */
export async function getFirstPageTarget(connection: CDPConnection): Promise<TargetInfo> {
  const { targetInfos } = await connection.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) {
    throw new Error(`No page target found (targets: ${targetInfos.map((t) => t.type).join(', ') || 'none'})`);
  }
  return page;
}

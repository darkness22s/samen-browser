import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { CDPSession } from './session.js';

/** Handler for a CDP event. Receives the event params and the session id it came from (if any). */
export type CDPEventHandler = (params: any, sessionId?: string) => void;

export interface CDPErrorBody {
  code: number;
  message: string;
  data?: string;
}

interface CDPResponse {
  id?: number;
  result?: any;
  error?: CDPErrorBody;
  method?: string;
  params?: any;
  sessionId?: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

const NUL = 0;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

/**
 * CDP client over a byte pipe. Messages are JSON terminated by a NUL byte.
 * Chrome reads commands from `writable` (fd 3) and writes responses to `readable` (fd 4).
 */
export class CDPConnection extends EventEmitter {
  readonly #writable: Writable;
  readonly #readable: Readable;
  #nextId = 1;
  readonly #pending = new Map<number, PendingRequest>();
  /** method -> (sessionId | undefined) -> handlers. `undefined` key = handlers without a session filter. */
  readonly #handlers = new Map<string, Map<string | undefined, Set<CDPEventHandler>>>();
  readonly #cancelWaiters = new Set<(err: Error) => void>();
  /** Partial message bytes received so far (no NUL seen yet). */
  #chunks: Buffer[] = [];
  #disconnected = false;

  constructor(writable: Writable, readable: Readable) {
    super();
    this.#writable = writable;
    this.#readable = readable;
    readable.on('data', (chunk: Buffer) => this.#onData(chunk));
    readable.on('end', () => this.#markDisconnected(new Error('CDP pipe ended')));
    readable.on('close', () => this.#markDisconnected(new Error('CDP pipe closed')));
    readable.on('error', (err: Error) => this.#markDisconnected(err));
    writable.on('error', (err: Error) => this.#markDisconnected(err));
  }

  /** True once the pipe has ended, errored or `close()` was called. */
  get isDisconnected(): boolean {
    return this.#disconnected;
  }

  /** Send a CDP command. Rejects with the CDP error message, or when the connection closes. */
  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.#disconnected) {
      return Promise.reject(new Error(`CDP connection closed; cannot send ${method}`));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      const msg = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
      try {
        this.#writable.write(JSON.stringify(msg) + '\0');
      } catch (err) {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Subscribe to a CDP event. With `sessionId`, receives only that session's events.
   * Without it, receives the event for every session (and browser-level events).
   */
  on(method: string, handler: CDPEventHandler, sessionId?: string): this {
    if (method === 'disconnected') {
      super.on(method, handler);
      return this;
    }
    let bySession = this.#handlers.get(method);
    if (!bySession) {
      bySession = new Map();
      this.#handlers.set(method, bySession);
    }
    let set = bySession.get(sessionId);
    if (!set) {
      set = new Set();
      bySession.set(sessionId, set);
    }
    set.add(handler);
    return this;
  }

  off(method: string, handler: CDPEventHandler, sessionId?: string): this {
    if (method === 'disconnected') {
      super.off(method, handler);
      return this;
    }
    const bySession = this.#handlers.get(method);
    const set = bySession?.get(sessionId);
    if (bySession && set) {
      set.delete(handler);
      if (set.size === 0) bySession.delete(sessionId);
      if (bySession.size === 0) this.#handlers.delete(method);
    }
    return this;
  }

  /**
   * Overloads:
   *  - once(event, listener): EventEmitter semantics (e.g. 'disconnected').
   *  - once(method, sessionId?, timeoutMs?): resolves with the next matching CDP event's params.
   */
  once(event: string, listener: (...args: any[]) => void): this;
  once(method: string, sessionId?: string, timeoutMs?: number): Promise<any>;
  once(method: string, a?: unknown, b?: number): this | Promise<any> {
    if (typeof a === 'function') {
      super.once(method, a as (...args: any[]) => void);
      return this;
    }
    return this.waitForEvent(method, () => true, a as string | undefined, b ?? DEFAULT_WAIT_TIMEOUT_MS);
  }

  /** Resolves with the params of the first event for which `predicate` returns true. */
  waitForEvent(
    method: string,
    predicate: (params: any) => boolean = () => true,
    sessionId?: string,
    timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
  ): Promise<any> {
    return new Promise<any>((resolve, reject) => {
      if (this.#disconnected) {
        reject(new Error(`CDP connection closed; cannot wait for ${method}`));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.off(method, handler, sessionId);
        this.#cancelWaiters.delete(cancel);
      };
      const cancel = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const handler: CDPEventHandler = (params) => {
        let matched: boolean;
        try {
          matched = predicate(params);
        } catch (err) {
          cancel(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (!matched) return;
        cleanup();
        resolve(params);
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${method}`));
      }, timeoutMs);
      this.#cancelWaiters.add(cancel);
      this.on(method, handler, sessionId);
    });
  }

  createSession(sessionId: string): CDPSession {
    return new CDPSession(this, sessionId);
  }

  /** Close the pipes. Pending requests are rejected and 'disconnected' is emitted once. */
  close(): void {
    this.#markDisconnected(new Error('connection closed by client'));
    try {
      this.#writable.end();
    } catch {
      // already gone
    }
    try {
      this.#readable.destroy();
    } catch {
      // already gone
    }
  }

  #onData(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const idx = chunk.indexOf(NUL, start);
      if (idx === -1) {
        if (start < chunk.length) this.#chunks.push(start === 0 ? chunk : chunk.subarray(start));
        return;
      }
      const piece = chunk.subarray(start, idx);
      let raw: Buffer;
      if (this.#chunks.length === 0) {
        raw = piece;
      } else {
        this.#chunks.push(piece);
        raw = Buffer.concat(this.#chunks);
        this.#chunks = [];
      }
      start = idx + 1;
      if (raw.length > 0) this.#dispatchRaw(raw);
    }
  }

  #dispatchRaw(raw: Buffer): void {
    let msg: CDPResponse;
    try {
      msg = JSON.parse(raw.toString('utf8')) as CDPResponse;
    } catch (err) {
      console.error('[samen/cdp] dropped malformed CDP message:', err);
      return;
    }
    if (typeof msg.id === 'number') {
      const req = this.#pending.get(msg.id);
      if (!req) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        const detail = msg.error.data ? ` (${msg.error.data})` : '';
        req.reject(new Error(`${req.method} failed: ${msg.error.message}${detail}`));
      } else {
        req.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      this.#dispatchEvent(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  #dispatchEvent(method: string, params: any, sessionId: string | undefined): void {
    const bySession = this.#handlers.get(method);
    if (!bySession) return;
    const targets: CDPEventHandler[] = [];
    if (sessionId !== undefined) {
      const forSession = bySession.get(sessionId);
      if (forSession) targets.push(...forSession);
    }
    const anySession = bySession.get(undefined);
    if (anySession) targets.push(...anySession);
    for (const handler of targets) {
      try {
        handler(params, sessionId);
      } catch (err) {
        console.error(`[samen/cdp] handler for ${method} threw:`, err);
      }
    }
  }

  #markDisconnected(reason: Error): void {
    if (this.#disconnected) return;
    this.#disconnected = true;
    this.#chunks = [];
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const req of pending) {
      req.reject(new Error(`CDP connection closed while awaiting ${req.method}: ${reason.message}`));
    }
    const cancels = [...this.#cancelWaiters];
    this.#cancelWaiters.clear();
    for (const cancel of cancels) {
      cancel(new Error(`CDP connection closed: ${reason.message}`));
    }
    this.emit('disconnected', reason);
  }
}

import { isPromise } from 'node:util/types';
import { DISCARDED, sanitize } from '@flashcatcloud/browser-core';
import type { BeforeSendEvent, InitConfiguration } from '../config';
import { displayError, displayWarn } from '../tools/display';
import type { RumEvent, RumErrorEvent } from './rum';
import { warnIfInvalidOperationName } from './rum/operation';

/** One synchronous callback and reentry guard shared by assembly and native crash recovery. */
export class BeforeSendProcessor {
  private running = false;
  private warnedAboutReentry = false;
  private warnedAboutCopyFailure = false;

  constructor(private readonly callback: NonNullable<InitConfiguration['beforeSend']>) {}

  get isRunning(): boolean {
    return this.running;
  }

  process(event: RumEvent): RumEvent | DISCARDED {
    if (event.type !== 'view' && event.type !== 'error' && event.type !== 'resource' && event.type !== 'vital') {
      return event;
    }
    if (this.running) {
      if (event.type === 'view') return event;
      if (!this.warnedAboutReentry) {
        // An application can forward console warnings back to the SDK.
        this.warnedAboutReentry = true;
        displayWarn('Events reported synchronously inside beforeSend are dropped to prevent recursion.');
      }
      return DISCARDED;
    }
    this.running = true;
    try {
      let copy: ReturnType<typeof cloneForBeforeSend>;
      try {
        copy = cloneForBeforeSend(event);
      } catch {
        if (!this.warnedAboutCopyFailure) {
          this.warnedAboutCopyFailure = true;
          try {
            displayWarn('beforeSend could not copy an event. Uncopyable detail events are dropped and views are kept.');
          } catch {
            // Logging failures must not bypass the discard decision.
          }
        }
        return event.type === 'view' ? event : DISCARDED;
      }
      const { source, draft } = copy;
      const result = this.invoke(draft);
      if (result === false) {
        if (event.type !== 'view') return DISCARDED;
        displayWarn('beforeSend cannot discard view events.');
      }
      return applyChanges(source, draft);
    } catch {
      displayError('beforeSend could not process this event.');
      return event;
    } finally {
      this.running = false;
    }
  }

  private invoke(draft: BeforeSendEvent): unknown {
    try {
      const { callback } = this;
      const result: unknown = callback(draft);
      // Only a synchronous false filters. A rejection must not generate another RUM error.
      if (isPromise(result)) {
        void result.catch(() => undefined);
      }
      return result;
    } catch {
      // Keep valid edits made before the throw. Do not log customer data or the exception.
      displayError('beforeSend failed.');
      return undefined;
    }
  }
}

function cloneForBeforeSend(event: RumEvent): { source: RumEvent; draft: BeforeSendEvent } {
  try {
    return { source: event, draft: structuredClone(event) as BeforeSendEvent };
  } catch (error) {
    if (event.context === undefined) throw error;
    // Normalize once so a custom toJSON cannot change the value between filtering and batching.
    // Browser Core's default limit would truncate the input and log the original context.
    const context = sanitize(event.context, Infinity);
    // A root toJSON can also return a primitive or array. RUM context must be an object.
    const source = {
      ...event,
      context: context && typeof context === 'object' && !Array.isArray(context) ? context : undefined,
    };
    return { source, draft: structuredClone(source) as BeforeSendEvent };
  }
}

// Read each property once. A throwing accessor or a malformed parent invalidates only that field.
function read(parent: unknown, key: string): unknown {
  try {
    if (
      parent &&
      typeof parent === 'object' &&
      !Array.isArray(parent) &&
      Object.prototype.hasOwnProperty.call(parent, key)
    ) {
      return (parent as Record<string, unknown>)[key];
    }
  } catch {
    // A callback may have installed a getter or proxy.
  }
  return undefined;
}

function readString(parent: unknown, key: string): string | undefined {
  const value = read(parent, key);
  return typeof value === 'string' ? value : undefined;
}

function applyChanges(event: RumEvent, draft: BeforeSendEvent): RumEvent {
  // Select permissions using the original discriminator, never a customer-supplied one.
  const result = { ...event };
  const view = read(draft, 'view');
  if (event.view) {
    const name = readString(view, 'name');
    result.view = {
      ...event.view,
      url: readString(view, 'url') ?? event.view.url,
      ...(name !== undefined && { name }),
    };
  }
  if (event.type !== 'vital') {
    const service = readString(draft, 'service');
    const version = readString(draft, 'version');
    if (service !== undefined) result.service = service;
    if (version !== undefined) result.version = version;
  }
  switch (result.type) {
    case 'resource': {
      const url = readString(read(draft, 'resource'), 'url');
      if (url !== undefined) result.resource = { ...result.resource, url };
      break;
    }
    case 'error':
      result.error = rewriteError(result.error, read(draft, 'error'));
      break;
    case 'vital': {
      const name = readString(read(draft, 'vital'), 'name');
      if (name?.trim() && name !== result.vital.name) {
        warnIfInvalidOperationName('beforeSend', name);
        result.vital = { ...result.vital, name };
      }
      break;
    }
  }
  return result;
}

function rewriteError(original: RumErrorEvent['error'], draft: unknown): RumErrorEvent['error'] {
  const message = readString(draft, 'message') ?? original.message;
  const error = { ...original, message };
  if (original.is_crash) return error;

  const fingerprint = readString(draft, 'fingerprint');
  if (fingerprint?.trim()) error.fingerprint = fingerprint;
  if (original.stack === undefined) return error;

  const stack = readString(draft, 'stack');
  if (stack !== undefined && stack !== original.stack) {
    error.stack = stack;
  } else if (message !== original.message) {
    // toStackTraceString duplicates the entire (possibly multiline) message before the frames.
    // Concatenate literally so replacement patterns such as $& cannot restore the original.
    const label = (original.type || 'Error') + ': ';
    const prefix = label + original.message;
    if (original.stack === prefix || original.stack.startsWith(prefix + '\n')) {
      error.stack = label + message + original.stack.slice(prefix.length);
    }
  }
  return error;
}

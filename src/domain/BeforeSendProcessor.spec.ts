import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISCARDED } from '@flashcatcloud/browser-core';
import type { BeforeSendEvent, InitConfiguration } from '../config';
import { createServerRumError, createServerRumResource, createServerRumView } from '../mocks.specUtil';
import { displayError, displayWarn } from '../tools/display';
import { BeforeSendProcessor } from './BeforeSendProcessor';
import type { RumVitalOperationStepEvent } from './rum';

vi.mock('../tools/display', () => ({ displayError: vi.fn(), displayWarn: vi.fn() }));

// Exercise values a JavaScript customer can return outside the public TypeScript signature.
function fromJS(callback: (draft: BeforeSendEvent) => unknown) {
  return new BeforeSendProcessor(callback as NonNullable<InitConfiguration['beforeSend']>);
}

describe('BeforeSendProcessor', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([true, undefined, null, 0, 'keep', { then: false }])('retains valid edits for %j', (result) => {
    const original = createServerRumResource({ resource: { url: 'private', status_code: 200 } });
    const processor = fromJS((draft) => {
      if (draft.type === 'resource') draft.resource.url = '';
      return result;
    });
    expect(processor.process(original)).toEqual({ ...original, resource: { ...original.resource, url: '' } });
    expect(original.resource.url).toBe('private');
  });

  it('exposes a full detached event in one argument and only applies allowed edits', () => {
    const original = createServerRumResource({
      resource: { url: 'private', status_code: 404, method: 'GET', duration: 123 },
      context: { nested: ['original'] },
      service: 'desktop',
    });
    const callback = vi.fn((draft: BeforeSendEvent) => {
      if (draft.type !== 'resource') return;
      draft.resource.url = 'public';
      draft.view.name = 'changed';
      draft.view.url = 'app://home';
      draft.service = 'billing';
      draft.version = '1.0';
      Object.assign(draft.resource, { status_code: 201 });
      Object.assign(draft.view, { id: 'forged' });
      (draft.context!.nested as string[]).push('new');
      Object.assign(draft, { type: 'vital', extra: 'ignored' });
    });
    const output = new BeforeSendProcessor(callback).process(original);
    expect(callback.mock.calls[0]).toHaveLength(1);
    const [copy] = callback.mock.calls[0];
    expect(copy).toMatchObject({ session: original.session, resource: { method: 'GET', duration: 123 } });
    Object.assign(copy.view, { name: 'late edit' });
    expect(output).toEqual({
      ...original,
      view: { ...original.view, name: 'changed', url: 'app://home' },
      resource: { ...original.resource, url: 'public' },
      service: 'billing',
      version: '1.0',
    });
    expect(original).toMatchObject({
      context: { nested: ['original'] },
      service: 'desktop',
      resource: { url: 'private' },
    });
    expect(original).not.toHaveProperty('version');
  });

  it('filters on the status code and leaves other events alone', () => {
    const processor = new BeforeSendProcessor(
      (draft) => draft.type !== 'resource' || draft.resource.status_code !== 404
    );
    expect(processor.process(createServerRumResource({ resource: { status_code: 404 } }))).toBe(DISCARDED);
    const success = createServerRumResource({ resource: { status_code: 200 } });
    expect(processor.process(success)).toEqual(success);
  });

  it('retains views with valid edits even on false, and drops details on false', () => {
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'view') {
        draft.view.name = 'renamed';
        draft.service = 'service';
        draft.version = 'version';
      }
      return false;
    });
    expect(processor.process(createServerRumView())).toMatchObject({
      view: { name: 'renamed' },
      service: 'service',
      version: 'version',
    });
    expect(displayWarn).toHaveBeenCalledOnce();
    expect(processor.process(createServerRumResource())).toBe(DISCARDED);
    expect(processor.process(createServerRumError())).toBe(DISCARDED);
  });

  it.each([null, undefined, 4, [], {}, { url: 7 }, { url: null }])(
    'ignores only the invalid field or parent %j',
    (parent) => {
      const original = createServerRumResource({ service: 'desktop' });
      const processor = new BeforeSendProcessor((draft) => {
        Object.assign(draft, { resource: parent, service: 7, version: 'valid' });
      });
      expect(processor.process(original)).toEqual({ ...original, version: 'valid' });
    }
  );

  it('reads a replacement field just once, so the validated value is the one that is sent', () => {
    const read = vi.fn().mockReturnValueOnce('safe').mockReturnValue('private');
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'resource') Object.defineProperty(draft.resource, 'url', { get: read });
    });
    expect(processor.process(createServerRumResource())).toMatchObject({ resource: { url: 'safe' } });
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(['', ' \t', 'checkout'])('validates operation name %j and preserves its other properties', (name) => {
    const original = {
      type: 'vital',
      service: 'original',
      version: '1',
      view: { id: 'v', name: 'home', url: 'url' },
      vital: { id: 'step', name: 'private', step_type: 'start', type: 'operation_step' },
    } as RumVitalOperationStepEvent;
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'vital') {
        draft.vital.name = name;
        draft.view.name = 'changed';
        Object.assign(draft, { service: 'invalid', version: 'invalid' });
      }
    });
    expect(processor.process(original)).toEqual({
      ...original,
      view: { ...original.view, name: 'changed' },
      vital: { ...original.vital, name: name.trim() ? name : 'private' },
    });
    expect(displayWarn).not.toHaveBeenCalled();
  });

  it('warns on an invalid replacement without logging either name or restoring the original', () => {
    const original = { type: 'vital', vital: { name: 'private' } } as RumVitalOperationStepEvent;
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'vital') draft.vital.name = 'new/name';
    });
    expect(processor.process(original)).toMatchObject({ vital: { name: 'new/name' } });
    expect(displayWarn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('beforeSend'));
    const warning = vi.mocked(displayWarn).mock.calls[0][0];
    expect(warning).toContain('does not match');
    expect(warning).not.toContain('private');
    expect(warning).not.toContain('new/name');
  });

  it('does not repeat an operation name warning when the callback leaves the name alone', () => {
    const original = { type: 'vital', vital: { name: 'private/name' } } as RumVitalOperationStepEvent;
    expect(new BeforeSendProcessor(() => true).process(original)).toEqual(original);
    expect(displayWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['TypeError', 'one\ntwo', 'masked', '\n  at f @ app:///main.js:1:2'],
    ['', 'secret', '', ''],
    ['Error', 'secret', "$& and $'", '\n  at f @ app:///secret.js:3:4'],
    ['Error', 'private', 'safe', ''],
  ])('rewrites only the complete %s message %j as literal text', (type, message, replacement, frames) => {
    const prefix = (type || 'Error') + ': ';
    const original = createServerRumError({ error: { type, message, stack: prefix + message + frames } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') draft.error.message = replacement;
    });
    expect(processor.process(original)).toMatchObject({
      error: { message: replacement, stack: prefix + replacement + frames },
    });
  });

  it.each([
    { stack: 'Error: secret extra\nframes', is_crash: false },
    { stack: 'Error: secret\nframes', is_crash: true },
  ])('leaves an unrelated or native stack alone', ({ stack, is_crash }) => {
    const original = createServerRumError({ error: { stack, is_crash, message: 'secret' } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') draft.error.message = 'safe';
    });
    expect(processor.process(original)).toMatchObject({ error: { message: 'safe', stack } });
  });

  it('preserves optional strings deleted from the draft', () => {
    const original = createServerRumError({
      service: 'desktop',
      version: '1.0',
      view: { name: 'home' },
      error: { stack: 'Error: Oops\n  at run @ app:///main.js:1:2', fingerprint: 'group' },
    });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type !== 'error' || draft.error.is_crash) return;
      delete draft.service;
      delete draft.version;
      delete draft.view.name;
      delete draft.error.stack;
      delete draft.error.fingerprint;
      draft.view.url = 'app://home';
    });
    expect(processor.process(original)).toMatchObject({
      service: 'desktop',
      version: '1.0',
      view: { name: 'home', url: 'app://home' },
      error: { stack: 'Error: Oops\n  at run @ app:///main.js:1:2', fingerprint: 'group' },
    });
    expect(displayWarn).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 42])('ignores a JS stack replacement of %j but still redacts the message', (stack) => {
    const original = createServerRumError({ error: { stack: 'Error: Oops\n  at run @ app:///main.js:1:2' } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') Object.assign(draft.error, { message: 'safe', stack });
    });
    expect(processor.process(original)).toMatchObject({
      error: { message: 'safe', stack: 'Error: safe\n  at run @ app:///main.js:1:2' },
    });
  });

  it('clears an existing JS stack with an empty string even when the message changes', () => {
    const original = createServerRumError({ error: { stack: 'Error: Oops\n  at run @ app:///private.js:1:2' } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error' && !draft.error.is_crash) {
        draft.error.message = 'safe';
        draft.error.stack = '';
      }
    });
    expect(processor.process(original)).toMatchObject({ error: { message: 'safe', stack: '' } });
  });

  it('prefers an explicit JS stack and accepts a non-crash fingerprint', () => {
    const original = createServerRumError({ error: { message: 'old', stack: 'Error: old' } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error' && !draft.error.is_crash) {
        draft.error.message = 'new';
        draft.error.stack = 'custom stack';
        draft.error.fingerprint = 'group';
      }
    });
    expect(processor.process(original)).toMatchObject({
      error: { message: 'new', stack: 'custom stack', fingerprint: 'group' },
    });
  });

  it('does not create missing stacks, accept blank fingerprints or rewrite native diagnostics', () => {
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') {
        Object.assign(draft.error, {
          is_crash: false,
          stack: 'changed',
          fingerprint: draft.error.is_crash ? 'changed' : ' ',
        });
      }
    });
    const native = createServerRumError({ error: { is_crash: true, stack: 'original', fingerprint: 'native' } });
    expect(processor.process(native)).toEqual(native);
    const ordinary = createServerRumError();
    expect(processor.process(ordinary)).toEqual(ordinary);
  });

  it('keeps completed edits on throw and never logs the exception', () => {
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') draft.error.message = 'safe';
      throw new Error('private exception');
    });
    expect(processor.process(createServerRumError())).toMatchObject({ error: { message: 'safe' } });
    expect(displayError).toHaveBeenCalledExactlyOnceWith('beforeSend failed.');
  });

  it('contains a non-callable option at invocation time', () => {
    const processor = new BeforeSendProcessor('abc' as unknown as NonNullable<InitConfiguration['beforeSend']>);
    const original = createServerRumError();
    expect(processor.process(original)).toEqual(original);
    expect(displayError).toHaveBeenCalledExactlyOnceWith('beforeSend failed.');
  });

  it('preserves cloneable context values without converting them to strings', () => {
    const original = createServerRumError({ context: { createdAt: new Date(0) } });
    const callback = vi.fn(() => true);
    new BeforeSendProcessor(callback).process(original);
    expect(callback).toHaveBeenCalledExactlyOnceWith(original);
  });

  it.each([
    { value: () => undefined, expected: '[Function] value' },
    { value: Symbol('demo'), expected: '[Symbol] demo' },
  ])('still filters an error when its context contains $expected', ({ value, expected }) => {
    const original = createServerRumError({ context: { page: 'checkout', nested: { value } } });
    const callback = vi.fn(() => false);
    expect(new BeforeSendProcessor(callback).process(original)).toBe(DISCARDED);
    expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: { page: 'checkout', nested: { value: expected } } })
    );
    expect(displayError).not.toHaveBeenCalled();
  });

  it('keeps the normalized context isolated from callback edits and the caller', () => {
    const onRetry = () => undefined;
    const original = createServerRumError({ view: { id: 'view' }, context: { onRetry, tags: ['original'] } });
    const processor = new BeforeSendProcessor((draft) => {
      if (draft.type === 'error') draft.error.message = 'edited';
      (draft.context!.tags as string[]).push('ignored');
      Object.assign(draft.view, { id: 'ignored' });
    });
    const output = processor.process(original);
    expect(original.error.message).toBe('Oops');
    expect(original.context).toEqual({ onRetry, tags: ['original'] });
    expect(output).toMatchObject({
      error: { message: 'edited' },
      context: { onRetry: '[Function] onRetry', tags: ['original'] },
      view: { id: 'view' },
    });
  });

  it('serializes exactly the context that passed the filter, even across retries', () => {
    const toJSON = vi.fn((key?: string) => (key === 'account' ? 'private' : 'masked'));
    const original = createServerRumError({ context: { account: { toJSON } } });
    const callback = vi.fn((draft: BeforeSendEvent) => draft.context?.account === 'masked');
    const output = new BeforeSendProcessor(callback).process(original);
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ context: { account: 'masked' } }));
    expect(output).not.toBe(DISCARDED);
    for (let i = 0; i < 2; i++) {
      expect(JSON.parse(JSON.stringify(output))).toMatchObject({ context: { account: 'masked' } });
    }
    expect(toJSON).toHaveBeenCalledOnce();
  });

  it('omits a context that serializes to a non-object from both the callback and the event', () => {
    const original = createServerRumError({ context: { toJSON: () => 'invalid' } });
    const callback = vi.fn(() => true);
    const output = new BeforeSendProcessor(callback).process(original);
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ context: undefined }));
    expect(output).toMatchObject({ context: undefined });
  });

  it('drops uncopyable details, keeps views, warns once and restores the reentry guard', () => {
    const callback = vi.fn(() => false);
    const processor = new BeforeSendProcessor(callback);
    const original = createServerRumError({ context: { onRetry: () => undefined }, extra: Symbol('private') });
    const view = Object.assign(createServerRumView(), { extra: Symbol('private') });
    expect(processor.process(original)).toBe(DISCARDED);
    expect(processor.process(view)).toBe(view);
    expect(callback).not.toHaveBeenCalled();
    expect(displayWarn).toHaveBeenCalledExactlyOnceWith(
      'beforeSend could not copy an event. Uncopyable detail events are dropped and views are kept.'
    );
    expect(processor.process(createServerRumError())).toBe(DISCARDED);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('still drops uncopyable details when logging throws', () => {
    vi.mocked(displayWarn).mockImplementationOnce(() => {
      throw new Error('Logging failed');
    });
    const processor = new BeforeSendProcessor(() => true);
    const event = createServerRumError({ extra: Symbol('private') });

    expect(processor.process(event)).toBe(DISCARDED);
  });

  it.each(['parent', 'field'])('ignores a throwing %s getter without losing other edits', (step) => {
    const processor = new BeforeSendProcessor((draft) => {
      draft.view.name = 'edited';
      if (draft.type !== 'error') return;
      const fail = () => {
        throw new Error('private');
      };
      if (step === 'parent') Object.defineProperty(draft, 'error', { get: fail });
      else Object.defineProperty(draft.error, 'message', { get: fail });
    });
    expect(processor.process(createServerRumError())).toMatchObject({
      error: { message: 'Oops' },
      view: { name: 'edited' },
    });
  });

  it('keeps synchronous edits without awaiting or reporting a rejected promise', async () => {
    const processor = fromJS(async (draft) => {
      draft.view.name = 'now';
      await Promise.resolve();
      draft.view.name = 'late';
      return false;
    });
    const output = processor.process(createServerRumResource());
    const error = createServerRumError();
    expect(fromJS(() => Promise.reject(new Error('private'))).process(error)).toEqual(error);
    expect(fromJS(() => Promise.resolve(false)).process(error)).toEqual(error);
    const then = vi.fn();
    expect(fromJS(() => ({ then })).process(error)).toEqual(error);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(output).toMatchObject({ view: { name: 'now' } });
    expect(then).not.toHaveBeenCalled();
    expect(displayError).not.toHaveBeenCalled();
  });

  it('passes nested views through without warning or invoking the callback again', () => {
    const view = createServerRumView();
    let nested: unknown;
    const callback = vi.fn(() => {
      nested = processor.process(view);
    });
    const processor = new BeforeSendProcessor(callback);
    processor.process(createServerRumError({ error: { is_crash: true } }));
    expect(nested).toBe(view);
    expect(callback).toHaveBeenCalledOnce();
    expect(displayWarn).not.toHaveBeenCalled();
  });

  it('warns once per processor even when the warning itself triggers another event', () => {
    for (const expectedWarnings of [1, 2]) {
      const nested: unknown[] = [];
      const processor = new BeforeSendProcessor(() => {
        nested.push(processor.process(createServerRumError()));
      });
      vi.mocked(displayWarn).mockImplementationOnce(() => {
        nested.push(processor.process(createServerRumResource()));
      });
      processor.process(createServerRumError());
      processor.process(createServerRumResource());
      expect(displayWarn).toHaveBeenCalledTimes(expectedWarnings);
      expect(nested).toEqual([DISCARDED, DISCARDED, DISCARDED]);
    }
  });
});

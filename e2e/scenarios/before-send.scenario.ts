import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RumErrorEvent, RumResourceEvent, RumViewEvent } from '@flashcatcloud/electron-sdk';
import type { Intake } from '../lib/intake';
import {
  test,
  expect,
  createUserDataDir,
  cleanupUserDataDir,
  launchAppManually,
  waitForCrashDump,
  ensureProcessGone,
} from '../lib/helpers';

async function readBatches(directory: string) {
  const files = (await readdir(directory)).filter((name) => /\.(tmp|log)$/.test(name));
  return (await Promise.all(files.map((name) => readFile(join(directory, name), 'utf8')))).join('\n');
}

for (const redact of [true, false]) {
  test.describe(redact ? 'with beforeSend' : 'without beforeSend', () => {
    test.use({ sdkConfig: { beforeSendScenario: redact ? 'redact' : undefined, includeTestQuery: true } });

    test('keeps the business request intact and persists the expected URL through retries', async ({
      electronApp,
      mainPage,
      intake,
      testServer,
    }) => {
      const directory = join(await electronApp.evaluate(({ app }) => app.getPath('userData')), 'rum');
      const clean = testServer.urlFor(200) + '?id=100';
      const original = clean + '&token=test-secret-123';
      const expected = redact ? clean : original;
      intake.rumStatus = 503;
      expect(await mainPage.mainHttpRequest(original)).toBe(200);
      expect(testServer.lastRequestUrl).toBe('/status/200?id=100&token=test-secret-123');

      // Wait for the trace exporter to deliver the resource before rotating the active batch.
      await expect.poll(() => readBatches(directory), { timeout: 10_000 }).toContain(expected);
      const pending = await readBatches(directory);
      await mainPage.flushTransport();
      const failed = (await intake.getEventsByType('resource'))[0].body as RumResourceEvent;
      expect(failed.resource).toMatchObject({ url: expected, status_code: 200 });
      expect(failed.resource.id).toBeTruthy();
      expect(failed).toMatchObject(
        redact ? { service: 'network', version: '2.0.0' } : { service: 'e2e-test-app', version: '1.0.0' }
      );
      expect((await readdir(directory)).some((name) => name.endsWith('.log'))).toBe(true);
      for (const batch of [pending, await readBatches(directory)]) {
        if (redact) expect(batch).not.toContain('test-secret-123');
        const events = batch
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown);
        expect(events).toContainEqual(failed);
      }

      expect(intake.getProtocolViolations()).toEqual([]);
      intake.clear();
      intake.rumStatus = 202;
      await mainPage.flushTransport();
      const retried = await intake.getEventsByType('resource');
      expect(retried.map((event) => event.body)).toEqual([failed]);
      expect(intake.getProtocolViolations()).toEqual([]);
    });
  });
}

test.describe('startup requests', () => {
  test.use({
    sdkConfig: async ({ testServer }, use) => {
      await use({ beforeSendScenario: 'redact', startupRequestUrl: testServer.urlFor(201) });
    },
  });

  test('skips resources exported before the main view is ready', async ({ mainPage, testServer, intake }) => {
    expect(testServer.lastRequestUrl).toBe('/status/201');
    expect(await mainPage.mainFetch(testServer.urlFor(200))).toBe(200);
    await mainPage.flushTransport();
    const resources = await intake.getEventsByType('resource');
    expect(resources).toHaveLength(1);
    expect(resources[0].body).toMatchObject({
      service: 'network',
      view: { id: expect.any(String), url: 'electron://main-process' },
      resource: { status_code: 200 },
    });
  });
});

test.describe('main-process fields', () => {
  test.use({ sdkConfig: { beforeSendScenario: 'redact' } });

  test('drops a 404 by status code and retains edited views on false', async ({ mainPage, intake, testServer }) => {
    expect(await mainPage.mainHttpRequest(testServer.urlFor(404))).toBe(404);
    expect(await mainPage.mainHttpRequest(testServer.urlFor(200))).toBe(200);
    await mainPage.flushTransport();
    const requests = await intake.getEventsByType('resource');
    expect(requests.map((entry) => (entry.body as RumResourceEvent).resource.status_code)).toEqual([200]);
    await mainPage.stopSession();
    await mainPage.flushTransport();
    const views = (await intake.getEventsByType('view')).map((entry) => entry.body as RumViewEvent);
    expect(views.find((entry) => !entry.view.is_active)).toMatchObject({
      service: 'e2e-test-app',
      version: '1.0.0',
      view: { name: 'main-view', resource: { count: 1 } },
    });
  });

  test('rewrites the error and its stack prefix and preserves the operation step', async ({ mainPage, intake }) => {
    await mainPage.generateManualError();
    await mainPage.startOperation('checkout');
    await mainPage.flushTransport();
    const error = (await intake.getEventsByType('error'))[0].body as RumErrorEvent;
    expect(error.error.message).toBe('redacted error');
    expect(error.error.stack).toMatch(/^Error: redacted error\n/);
    expect(JSON.stringify(error)).not.toContain('test manual error');
    expect((await intake.getEventsByType('vital'))[0].body).toMatchObject({
      vital: { name: 'anonymous-operation', step_type: 'start' },
    });
  });
});

test.describe('beforeSend invocation failures', () => {
  test.describe('invalid JavaScript option', () => {
    // @ts-expect-error Exercise the runtime path for callers without TypeScript.
    test.use({ sdkConfig: { beforeSend: 'abc' } });

    test('still starts and keeps the event', async ({ mainPage, intake }) => {
      await mainPage.startOperation('checkout');
      await mainPage.flushTransport();
      expect((await intake.getEventsByType('vital'))[0].body).toMatchObject({ vital: { name: 'checkout' } });
    });
  });

  test.describe('rejected promise', () => {
    test.use({ sdkConfig: { beforeSendScenario: 'reject' } });

    test('keeps synchronous edits without raising another error', async ({ mainPage, intake }) => {
      await mainPage.startOperation('checkout');
      await mainPage.flushTransport();
      expect((await intake.getEventsByType('vital'))[0].body).toMatchObject({ vital: { name: 'synchronous' } });
      await intake.assertNoNewEvents('error');
    });
  });
});

test.describe('discarded main-process events', () => {
  test.use({ sdkConfig: { beforeSendScenario: 'discard' } });

  test('keeps dropped events out of the view counters', async ({ mainPage, intake, testServer }) => {
    await mainPage.generateManualError();
    await mainPage.mainHttpRequest(testServer.urlFor(200));
    await mainPage.startOperation('checkout');
    await mainPage.flushTransport();
    await mainPage.stopSession();
    await mainPage.flushTransport();
    const views = (await intake.getEventsByType('view')).map((entry) => entry.body as RumViewEvent);
    expect(views.find((entry) => !entry.view.is_active)?.view).toMatchObject({
      error: { count: 0 },
      resource: { count: 0 },
    });
    const types = intake.getAllEvents().map((entry) => (entry.body as { type: string }).type);
    for (const type of ['resource', 'error', 'vital']) expect(types).not.toContain(type);
  });
});

test.describe('native crash recovery with beforeSend', () => {
  test.use({ sdkConfig: { sessionSampleRate: 0 } });

  async function crashAndWait(intake: Intake, directory: string) {
    const first = await launchAppManually(intake, directory);
    const pid = first.electronApp.process().pid;
    first.mainPage.crash();
    const dump = await waitForCrashDump(directory);
    await ensureProcessGone(pid);
    intake.clear();
    return dump;
  }

  test('only retries deletion of a dropped crash after restarting without beforeSend', async ({ intake }) => {
    test.setTimeout(90_000);
    const directory = await createUserDataDir();
    const markers = async () => (await readdir(directory)).filter((name) => name.startsWith('_fc_discarded_crash_'));
    try {
      const dump = await crashAndWait(intake, directory);
      const locked = await launchAppManually(intake, directory, 'await', {
        beforeSendScenario: 'discard-locked-crash',
      });
      try {
        await expect.poll(markers, { timeout: 15_000 }).toHaveLength(1);
        await locked.mainPage.flushTransport();
        await intake.assertNoNewEvents('error');
      } finally {
        await locked.electronApp.close();
      }
      expect((await stat(dump)).size).toBeGreaterThan(0);

      const next = await launchAppManually(intake, directory);
      try {
        await expect.poll(markers, { timeout: 15_000 }).toHaveLength(0);
        await expect(stat(dump)).rejects.toMatchObject({ code: 'ENOENT' });
        await next.mainPage.flushTransport();
        await intake.assertNoNewEvents('error');
      } finally {
        await next.electronApp.close();
      }
    } finally {
      await cleanupUserDataDir(directory);
    }
  });

  for (const beforeSendScenario of ['redact', 'discard'] as const) {
    test(`uses the next launch's callback to ${beforeSendScenario} the crash`, async ({ intake }) => {
      test.setTimeout(90_000);
      const directory = await createUserDataDir();
      const dump = await crashAndWait(intake, directory);

      const second = await launchAppManually(intake, directory, 'await', { beforeSendScenario });
      try {
        await expect
          .poll(
            () =>
              stat(dump).then(
                () => true,
                (error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
              ),
            { timeout: 15_000 }
          )
          .toBe(false);
        await second.mainPage.flushTransport();
        if (beforeSendScenario === 'discard') {
          await intake.assertNoNewEvents('error');
        } else {
          const errors = await intake.getEventsByType('error');
          expect(errors).toHaveLength(1);
          expect(errors[0].body).toMatchObject({ error: { message: 'redacted crash', is_crash: true } });
          expect(errors[0].body).not.toHaveProperty('beforeSendApplied');
        }
      } finally {
        await second.electronApp.close();
        await cleanupUserDataDir(directory);
      }
    });
  }
});

import { createServer, type Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

import {
  BluetoothCancelledError,
  createBluetoothTimeline,
  normalizeBluetoothAddress,
  normalizeBluetoothUuid,
  validatePeripheralDefinition,
  type BackendBluetoothEvent,
  type BluetoothTimelineEvent,
  type GattOperationEvent,
} from '@gattlab/core';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright';
import { describe, expect, it } from 'vitest';

import {
  CdpBluetoothBackendFactory,
  type CdpBackendDeadlineScheduler,
  type CdpBluetoothBackend,
} from '../src/backend.js';
import { type CdpOperationInterruption } from '../src/pending-operation-registry.js';
import { createCdpTransport, type CdpSessionLike } from '../src/transport.js';

const address = normalizeBluetoothAddress('40:40:40:40:40:01');
const serviceUuid = normalizeBluetoothUuid(
  '12345678-1234-5678-9abc-def123456b00',
);
const characteristicUuid = normalizeBluetoothUuid(
  '12345678-1234-5678-9abc-def123456b01',
);

const applicationHtml = `<!doctype html>
<html lang="en">
  <meta charset="utf-8">
  <title>GattLab backend teardown contract</title>
  <body>
    <button id="choose" type="button">Choose teardown sensor</button>
    <button id="connect" type="button">Connect teardown sensor</button>
    <button id="write-twice" type="button">Write teardown sensor twice</button>
    <script>
      window.contractState = {
        selection: { outcome: 'idle' },
        connection: { outcome: 'idle' },
        connectionAttempts: [],
        writes: [],
      };
      // Starts two writes on one characteristic without awaiting the first.
      document.querySelector('#write-twice').onclick = async () => {
        const server = await selectedDevice.gatt.connect();
        const service = await server.getPrimaryService('${serviceUuid}');
        const characteristic = await service.getCharacteristic(
          '${characteristicUuid}',
        );
        for (const value of [1, 2]) {
          const attempt = { outcome: 'pending' };
          window.contractState.writes.push(attempt);
          characteristic.writeValueWithResponse(new Uint8Array([value])).then(
            () => {
              attempt.outcome = 'written';
            },
            (error) => {
              attempt.outcome = 'rejected';
              attempt.errorName = error.name;
            },
          );
        }
      };
      let selectedDevice;
      document.querySelector('#choose').onclick = async () => {
        window.contractState.selection = { outcome: 'pending' };
        try {
          selectedDevice = await navigator.bluetooth.requestDevice({
            filters: [{ services: ['${serviceUuid}'] }],
          });
          window.contractState.selection = { outcome: 'selected' };
        } catch (error) {
          window.contractState.selection = {
            outcome: 'cancelled',
            errorName: error.name,
          };
        }
      };
      document.querySelector('#connect').onclick = async () => {
        const attempt = { outcome: 'pending' };
        window.contractState.connection = attempt;
        window.contractState.connectionAttempts.push(attempt);
        try {
          await selectedDevice.gatt.connect();
          attempt.outcome = 'connected';
        } catch (error) {
          attempt.outcome = 'rejected';
          attempt.errorName = error.name;
        }
      };
    </script>
  </body>
</html>`;

interface ApplicationServer {
  readonly server: Server;
  readonly url: string;
}

interface ApplicationSelection {
  readonly outcome: 'idle' | 'pending' | 'selected' | 'cancelled';
  readonly errorName?: string;
}

function startApplicationServer(): Promise<ApplicationServer> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(applicationHtml);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const location = server.address();
      if (location === null || typeof location === 'string') {
        reject(new TypeError('Expected a TCP application server address.'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${String(location.port)}` });
    });
  });
}

function closeApplicationServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

class ResourceAudit {
  readonly sessions: AuditedSession[] = [];
  readonly deadlines = new Set<ReturnType<typeof setTimeout>>();
  callerWaits = 0;

  readonly scheduler: CdpBackendDeadlineScheduler = {
    schedule: (deadlineMs, onDeadline) => {
      const timer = setTimeout(() => {
        this.deadlines.delete(timer);
        onDeadline();
      }, deadlineMs);
      this.deadlines.add(timer);
      return {
        cancel: () => {
          clearTimeout(timer);
          this.deadlines.delete(timer);
        },
      };
    },
  };

  session(session: CdpSessionLike): CdpSessionLike {
    const audited = new AuditedSession(session);
    this.sessions.push(audited);
    return audited;
  }

  async caller<T>(promise: Promise<T>): Promise<T> {
    this.callerWaits += 1;
    try {
      return await promise;
    } finally {
      this.callerWaits -= 1;
    }
  }

  snapshot(): {
    listeners: number;
    transportWaits: number;
    deadlines: number;
    callerWaits: number;
  } {
    return {
      listeners: this.sessions.reduce(
        (sum, session) => sum + session.listenerCount,
        0,
      ),
      transportWaits: this.sessions.reduce(
        (sum, session) => sum + session.waits,
        0,
      ),
      deadlines: this.deadlines.size,
      callerWaits: this.callerWaits,
    };
  }
}

class AuditedSession implements CdpSessionLike {
  readonly listeners = new Map<
    string,
    Map<(payload: unknown) => void, number>
  >();
  waits = 0;
  readonly #session: CdpSessionLike;

  constructor(session: CdpSessionLike) {
    this.#session = session;
  }

  get listenerCount(): number {
    return [...this.listeners.values()].reduce(
      (sum, listeners) =>
        sum +
        [...listeners.values()].reduce((total, count) => total + count, 0),
      0,
    );
  }

  async send(method: string, parameters?: object): Promise<unknown> {
    this.waits += 1;
    try {
      return await this.#session.send(method, parameters);
    } finally {
      this.waits -= 1;
    }
  }

  on(event: string, listener: (payload: unknown) => void): void {
    this.#session.on(event, listener);
    const listeners =
      this.listeners.get(event) ??
      new Map<(payload: unknown) => void, number>();
    listeners.set(listener, (listeners.get(listener) ?? 0) + 1);
    this.listeners.set(event, listeners);
  }

  off(event: string, listener: (payload: unknown) => void): void {
    this.#session.off(event, listener);
    const listeners = this.listeners.get(event);
    const count = listeners?.get(listener) ?? 0;
    if (count <= 1) listeners?.delete(listener);
    else listeners?.set(listener, count - 1);
    if (listeners?.size === 0) this.listeners.delete(event);
  }

  async detach(): Promise<void> {
    this.waits += 1;
    try {
      await this.#session.detach();
    } finally {
      this.waits -= 1;
    }
  }
}

class HangingGattResponseSession implements CdpSessionLike {
  readonly lifecycle: string[] = [];
  readonly #browserSession: CDPSession;
  readonly #hangingPageSession: CDPSession;

  constructor(browserSession: CDPSession, hangingPageSession: CDPSession) {
    this.#browserSession = browserSession;
    this.#hangingPageSession = hangingPageSession;
  }

  send(method: string, parameters?: object): Promise<unknown> {
    this.lifecycle.push(method);
    if (method === 'BluetoothEmulation.simulateGATTOperationResponse') {
      return this.#hangingPageSession.send('Runtime.evaluate', {
        expression: 'new Promise(() => {})',
        awaitPromise: true,
      });
    }
    return this.#browserSession.send(method, parameters);
  }

  on(event: string, listener: (payload: unknown) => void): void {
    this.#browserSession.on(event, listener);
  }

  off(event: string, listener: (payload: unknown) => void): void {
    this.#browserSession.off(event, listener);
  }

  async detach(): Promise<void> {
    this.lifecycle.push('browser-session.detach');
    try {
      await this.#hangingPageSession.detach();
    } finally {
      await this.#browserSession.detach();
    }
  }
}

async function createBackend(options: {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly browserSession?: CdpSessionLike;
  readonly flushedSnapshots: BluetoothTimelineEvent[][];
  readonly releaseOrder: string[];
  readonly audit: ResourceAudit;
  readonly operationDeadlineMs?: number;
}): Promise<CdpBluetoothBackend> {
  const timeline = createBluetoothTimeline({
    limit: 200,
    clock: { now: () => performance.now() },
  });
  const browserSession =
    options.browserSession ?? (await options.browser.newBrowserCDPSession());
  return new CdpBluetoothBackendFactory({
    browserName: options.browser.browserType().name(),
    browserTransport: createCdpTransport(
      'browser',
      options.audit.session(browserSession),
    ),
    pageTransport: createCdpTransport(
      'page',
      options.audit.session(await options.context.newCDPSession(options.page)),
    ),
    inspectWebBluetoothEnvironment: () =>
      options.page.evaluate(() => ({
        secureContext: globalThis.isSecureContext,
        navigatorBluetooth: 'bluetooth' in globalThis.navigator,
      })),
    timeline,
    clock: { now: () => performance.now() },
    deadlineScheduler: options.audit.scheduler,
    operationDeadlineMs: options.operationDeadlineMs ?? 5_000,
    promptDeadlineMs: 5_000,
    teardownDeadlineMs: 5_000,
    async flushArtifacts(events) {
      options.releaseOrder.push('artifacts');
      options.flushedSnapshots.push([...events]);
    },
    releaseLease: async () => {
      options.releaseOrder.push('lease');
    },
  }).start({ centralState: 'powered-on' });
}

function waitForGattOperation(
  backend: CdpBluetoothBackend,
  deadlineMs = 5_000,
): Promise<GattOperationEvent> {
  return new Promise((resolve, reject) => {
    let unsubscribe = (): void => undefined;
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('Timed out waiting for a GATT operation.'));
    }, deadlineMs);
    unsubscribe = backend.onEvent((event) => {
      if (event.kind !== 'gatt-operation') return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
  });
}

async function readSelection(page: Page): Promise<ApplicationSelection> {
  return page.evaluate(
    () =>
      (
        globalThis as unknown as {
          contractState: { selection: ApplicationSelection };
        }
      ).contractState.selection,
  );
}

describe('CdpBluetoothBackend real Chromium connection contract', () => {
  it('rejects an overlapping connection request without consuming the first operation', async () => {
    const definition = validatePeripheralDefinition({
      address,
      name: 'GattLab connection sensor',
      services: [{ uuid: serviceUuid, characteristics: [] }],
    });
    if (!definition.success) throw new Error('Expected a valid fixture.');

    const application = await startApplicationServer();
    let browser: Browser | undefined;
    let backend: CdpBluetoothBackend | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(process.platform === 'linux'
          ? { args: ['--enable-features=WebBluetooth'] }
          : {}),
      });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(application.url);
      const activeBackend = await createBackend({
        browser,
        context,
        page,
        flushedSnapshots: [],
        releaseOrder: [],
        audit: new ResourceAudit(),
      });
      backend = activeBackend;
      await activeBackend.addPeripheral(definition.value);

      const prompted = activeBackend.waitForDevicePrompt();
      await page
        .getByRole('button', { name: 'Choose teardown sensor' })
        .click();
      const prompt = await prompted;
      await expect
        .poll(() => prompt.devices)
        .toEqual([{ id: address, name: '' }]);
      await prompt.select(address);
      await expect
        .poll(() => readSelection(page))
        .toEqual({ outcome: 'selected' });

      const connect = page.getByRole('button', {
        name: 'Connect teardown sensor',
      });
      const requested = waitForGattOperation(activeBackend);
      await connect.click();
      const first = await requested;
      await connect.click();
      await expect
        .poll(() =>
          activeBackend.timeline
            .snapshot()
            .find(({ type }) => type === 'operation-concurrency-rejected'),
        )
        .toMatchObject({
          data: {
            pendingOperationId: first.operationId,
            operationType: 'connection',
          },
        });

      const readAttempts = () =>
        page.evaluate(
          () =>
            (
              globalThis as unknown as {
                contractState: {
                  connectionAttempts: readonly {
                    outcome: string;
                    errorName?: string;
                  }[];
                };
              }
            ).contractState.connectionAttempts,
        );
      expect(await readAttempts()).toEqual([
        { outcome: 'pending' },
        { outcome: 'pending' },
      ]);
      await activeBackend.respondToGattOperation({
        operationId: first.operationId,
        type: 'connection',
        result: 'success',
      });
      await expect
        .poll(async () =>
          (await readAttempts())
            .map(({ outcome, errorName }) => errorName ?? outcome)
            .sort(),
        )
        .toEqual(['NetworkError', 'connected']);
    } finally {
      try {
        await backend?.stop();
      } finally {
        try {
          await browser?.close();
        } finally {
          await closeApplicationServer(application.server);
        }
      }
    }
  });
});

describe('CdpBluetoothBackend real Chromium characteristic contract', () => {
  it('rejects an overlapping write and settles both application writes with one response', async () => {
    const definition = validatePeripheralDefinition({
      address,
      name: 'GattLab write sensor',
      services: [
        {
          uuid: serviceUuid,
          characteristics: [
            { uuid: characteristicUuid, properties: ['write'] },
          ],
        },
      ],
    });
    if (!definition.success) throw new Error('Expected a valid fixture.');

    const application = await startApplicationServer();
    let browser: Browser | undefined;
    let backend: CdpBluetoothBackend | undefined;
    let unsubscribe = (): void => undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(process.platform === 'linux'
          ? { args: ['--enable-features=WebBluetooth'] }
          : {}),
      });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(application.url);
      const activeBackend = await createBackend({
        browser,
        context,
        page,
        flushedSnapshots: [],
        releaseOrder: [],
        audit: new ResourceAudit(),
      });
      backend = activeBackend;
      const events: BackendBluetoothEvent[] = [];
      unsubscribe = activeBackend.onEvent((event) => {
        events.push(event);
      });
      const nextEvent = async (
        type: BackendBluetoothEvent['type'],
      ): Promise<BackendBluetoothEvent> => {
        await expect
          .poll(() => events.some((event) => event.type === type), {
            timeout: 5_000,
          })
          .toBe(true);
        const index = events.findIndex((event) => event.type === type);
        const [event] = events.splice(index, 1);
        if (event === undefined) throw new Error(`Expected a ${type} event.`);
        return event;
      };
      await activeBackend.addPeripheral(definition.value);

      const prompted = activeBackend.waitForDevicePrompt();
      await page
        .getByRole('button', { name: 'Choose teardown sensor' })
        .click();
      const prompt = await prompted;
      await expect
        .poll(() => prompt.devices)
        .toEqual([{ id: address, name: '' }]);
      await prompt.select(address);
      await expect
        .poll(() => readSelection(page))
        .toEqual({ outcome: 'selected' });

      await page
        .getByRole('button', { name: 'Write teardown sensor twice' })
        .click();
      for (const type of ['connection', 'discovery'] as const) {
        const { operationId } = await nextEvent(type);
        await activeBackend.respondToGattOperation({
          operationId,
          type,
          result: 'success',
        });
      }
      const first = await nextEvent('write');
      expect(first).toMatchObject({
        kind: 'characteristic-operation',
        data: new Uint8Array([1]),
      });
      // Chromium reports the second write while the first is unanswered.
      await expect
        .poll(() =>
          activeBackend.timeline
            .snapshot()
            .find(({ type }) => type === 'operation-concurrency-rejected'),
        )
        .toMatchObject({
          data: {
            pendingOperationId: first.operationId,
            operationType: 'write',
          },
        });
      const readWrites = () =>
        page.evaluate(
          () =>
            (
              globalThis as unknown as {
                contractState: {
                  writes: readonly { outcome: string; errorName?: string }[];
                };
              }
            ).contractState.writes,
        );
      expect(await readWrites()).toEqual([
        { outcome: 'pending' },
        { outcome: 'pending' },
      ]);

      await activeBackend.respondToCharacteristicOperation({
        operationId: first.operationId,
        type: 'write',
        result: 'success',
      });
      // CDP addresses the response by characteristic and operation type, so it
      // also resolves the write GattLab could not register.
      await expect
        .poll(readWrites)
        .toEqual([{ outcome: 'written' }, { outcome: 'written' }]);
      expect(events.filter(({ type }) => type === 'write')).toEqual([]);
    } finally {
      unsubscribe();
      try {
        await backend?.stop();
      } finally {
        try {
          await browser?.close();
        } finally {
          await closeApplicationServer(application.server);
        }
      }
    }
  });
});

describe('CdpBluetoothBackend real Chromium held operation contract', () => {
  interface HeldConnectionContext {
    readonly backend: CdpBluetoothBackend;
    readonly operation: GattOperationEvent;
    readConnection(): Promise<{ outcome: string; errorName?: string }>;
  }

  async function withPendingConnection(
    operationDeadlineMs: number,
    body: (context: HeldConnectionContext) => Promise<void>,
  ): Promise<void> {
    const definition = validatePeripheralDefinition({
      address,
      name: 'GattLab held sensor',
      services: [{ uuid: serviceUuid, characteristics: [] }],
    });
    if (!definition.success) throw new Error('Expected a valid fixture.');

    const application = await startApplicationServer();
    let browser: Browser | undefined;
    let backend: CdpBluetoothBackend | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(process.platform === 'linux'
          ? { args: ['--enable-features=WebBluetooth'] }
          : {}),
      });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(application.url);
      const activeBackend = await createBackend({
        browser,
        context,
        page,
        flushedSnapshots: [],
        releaseOrder: [],
        audit: new ResourceAudit(),
        operationDeadlineMs,
      });
      backend = activeBackend;
      await activeBackend.addPeripheral(definition.value);

      const prompted = activeBackend.waitForDevicePrompt();
      await page
        .getByRole('button', { name: 'Choose teardown sensor' })
        .click();
      const prompt = await prompted;
      await expect
        .poll(() => prompt.devices)
        .toEqual([{ id: address, name: '' }]);
      await prompt.select(address);
      await expect
        .poll(() => readSelection(page))
        .toEqual({ outcome: 'selected' });

      const requested = waitForGattOperation(activeBackend);
      await page
        .getByRole('button', { name: 'Connect teardown sensor' })
        .click();
      const operation = await requested;
      await body({
        backend: activeBackend,
        operation,
        readConnection: () =>
          page.evaluate(
            () =>
              (
                globalThis as unknown as {
                  contractState: {
                    connection: { outcome: string; errorName?: string };
                  };
                }
              ).contractState.connection,
          ),
      });
    } finally {
      try {
        await backend?.stop();
      } finally {
        try {
          await browser?.close();
        } finally {
          await closeApplicationServer(application.server);
        }
      }
    }
  }

  it('settles the application with a response sent after a held connection outlives its deadline', async () => {
    const operationDeadlineMs = 500;
    await withPendingConnection(
      operationDeadlineMs,
      async ({ backend, operation, readConnection }) => {
        expect(backend.holdOperation(operation.operationId)).toBe(true);

        // Outliving the operation deadline is the behavior under test, so this
        // one wait is measured in time rather than synchronized on an event.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, operationDeadlineMs * 2);
        });
        expect(
          backend.timeline
            .snapshot()
            .filter(({ operationId }) => operationId === operation.operationId)
            .map(({ type }) => type),
        ).toEqual([
          'operation-received',
          'operation-pending',
          'operation-held',
        ]);
        expect(await readConnection()).toEqual({ outcome: 'pending' });

        await backend.respondToGattOperation({
          operationId: operation.operationId,
          type: 'connection',
          result: 'success',
        });
        await expect.poll(readConnection).toEqual({ outcome: 'connected' });
      },
    );
  });

  it('answers a held connection with an error before disconnecting and reports the interruption', async () => {
    await withPendingConnection(
      5_000,
      async ({ backend, operation, readConnection }) => {
        const interruptions: CdpOperationInterruption[] = [];
        expect(
          backend.holdOperation(operation.operationId, (interruption) => {
            interruptions.push(interruption);
          }),
        ).toBe(true);
        expect(await readConnection()).toEqual({ outcome: 'pending' });

        await backend.disconnect(address);

        await expect
          .poll(readConnection)
          .toEqual({ outcome: 'rejected', errorName: 'NetworkError' });
        expect(interruptions).toMatchObject([
          {
            reason: 'peripheral-disconnected',
            cause: { code: 'BLUETOOTH_CANCELLED' },
            response: {
              error: 'remote-user-terminated-connection',
              delivery: 'succeeded',
            },
          },
        ]);
      },
    );
  });
});

describe('CdpBluetoothBackend real Chromium teardown contract', () => {
  it('disables before an in-flight detach, releases after artifacts, and gives the next lease an empty registry', async () => {
    const definition = validatePeripheralDefinition({
      address,
      name: 'GattLab teardown sensor',
      services: [{ uuid: serviceUuid, characteristics: [] }],
    });
    if (!definition.success) throw new Error('Expected a valid fixture.');

    const application = await startApplicationServer();
    const browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'linux'
        ? { args: ['--enable-features=WebBluetooth'] }
        : {}),
    });
    let firstContext: BrowserContext | undefined;
    let secondContext: BrowserContext | undefined;
    let firstBackend: CdpBluetoothBackend | undefined;
    let secondBackend: CdpBluetoothBackend | undefined;

    try {
      firstContext = await browser.newContext();
      const firstPage = await firstContext.newPage();
      await firstPage.goto(application.url);
      const hangingPageSession = await firstContext.newCDPSession(firstPage);
      const hangingBrowserSession = new HangingGattResponseSession(
        await browser.newBrowserCDPSession(),
        hangingPageSession,
      );
      const firstSnapshots: BluetoothTimelineEvent[][] = [];
      const firstReleaseOrder: string[] = [];
      const firstAudit = new ResourceAudit();
      firstBackend = await createBackend({
        browser,
        context: firstContext,
        page: firstPage,
        browserSession: hangingBrowserSession,
        flushedSnapshots: firstSnapshots,
        releaseOrder: firstReleaseOrder,
        audit: firstAudit,
      });
      await firstBackend.addPeripheral(definition.value);

      const firstPromptPromise = firstAudit.caller(
        firstBackend.waitForDevicePrompt(),
      );
      await firstPage
        .getByRole('button', { name: 'Choose teardown sensor' })
        .click();
      const firstPrompt = await firstPromptPromise;
      await expect
        .poll(() => firstPrompt.devices, { timeout: 5_000 })
        .toEqual([{ id: address, name: '' }]);
      await firstAudit.caller(firstPrompt.select(address));
      await firstPage.waitForFunction(
        () =>
          (
            globalThis as unknown as {
              contractState: { selection: ApplicationSelection };
            }
          ).contractState.selection.outcome === 'selected',
      );

      const operationPromise = firstAudit.caller(
        waitForGattOperation(firstBackend),
      );
      await firstPage
        .getByRole('button', { name: 'Connect teardown sensor' })
        .click();
      const operation = await operationPromise;
      const response = firstAudit.caller(
        firstBackend.respondToGattOperation({
          operationId: operation.operationId,
          type: 'connection',
          result: 'success',
        }),
      );
      const responseOutcome = response.then(
        () => undefined,
        (cause: unknown) => cause,
      );

      await firstAudit.caller(firstBackend.stop());
      expect(await responseOutcome).toBeInstanceOf(BluetoothCancelledError);
      expect(firstBackend.timeline.closed).toBe(true);
      expect(firstReleaseOrder).toEqual(['artifacts', 'lease']);
      expect(hangingBrowserSession.lifecycle.slice(-2)).toEqual([
        'BluetoothEmulation.disable',
        'browser-session.detach',
      ]);
      expect(firstSnapshots[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'operation-late-completion',
            operationId: operation.operationId,
            status: 'cancelled',
            data: expect.objectContaining({ completion: 'protocol-failure' }),
          }),
          expect.objectContaining({
            type: 'pending-operation-settlement',
            status: 'succeeded',
          }),
        ]),
      );
      expect(firstAudit.snapshot()).toEqual({
        listeners: 0,
        transportWaits: 0,
        deadlines: 0,
        callerWaits: 0,
      });
      firstBackend = undefined;

      secondContext = await browser.newContext();
      const secondPage = await secondContext.newPage();
      await secondPage.goto(application.url);
      const secondSnapshots: BluetoothTimelineEvent[][] = [];
      const secondReleaseOrder: string[] = [];
      const secondAudit = new ResourceAudit();
      secondBackend = await createBackend({
        browser,
        context: secondContext,
        page: secondPage,
        flushedSnapshots: secondSnapshots,
        releaseOrder: secondReleaseOrder,
        audit: secondAudit,
      });

      const emptyPromptPromise = secondAudit.caller(
        secondBackend.waitForDevicePrompt(),
      );
      await secondPage
        .getByRole('button', { name: 'Choose teardown sensor' })
        .click();
      const emptyPrompt = await emptyPromptPromise;
      expect(emptyPrompt.devices).toEqual([]);
      await secondAudit.caller(emptyPrompt.cancel());
      await secondPage.waitForFunction(
        () =>
          (
            globalThis as unknown as {
              contractState: { selection: ApplicationSelection };
            }
          ).contractState.selection.outcome === 'cancelled',
      );
      expect(await readSelection(secondPage)).toEqual({
        outcome: 'cancelled',
        errorName: 'NotFoundError',
      });

      const secondCancelledWait = secondAudit
        .caller(secondBackend.waitForDevicePrompt())
        .then(
          () => undefined,
          (cause: unknown) => cause,
        );
      await secondAudit.caller(secondBackend.stop());
      expect(await secondCancelledWait).toBeInstanceOf(BluetoothCancelledError);
      expect(secondReleaseOrder).toEqual(['artifacts', 'lease']);
      expect(secondBackend.timeline.closed).toBe(true);
      expect(secondAudit.snapshot()).toEqual({
        listeners: 0,
        transportWaits: 0,
        deadlines: 0,
        callerWaits: 0,
      });
      expect(secondSnapshots[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'pending-operation-settlement',
            status: 'succeeded',
          }),
        ]),
      );
      expect(
        secondSnapshots
          .flat()
          .some((event) => event.operationId === operation.operationId),
      ).toBe(false);
      secondBackend = undefined;
    } finally {
      await firstBackend?.stop().catch(() => undefined);
      await secondBackend?.stop().catch(() => undefined);
      if (firstContext !== undefined) await firstContext.close();
      if (secondContext !== undefined) await secondContext.close();
      await browser.close();
      await closeApplicationServer(application.server);
    }
  });
});

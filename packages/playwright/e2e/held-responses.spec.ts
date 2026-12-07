import type { Page } from '@playwright/test';

import {
  bytes,
  type BluetoothLab,
  type PeripheralHandle,
} from '../src/index.js';
import { expect, publicTest as test } from './fixtures.js';
import {
  applicationCharacteristicUuid,
  applicationServiceUuid,
} from './support/application-server.js';

interface ApplicationState {
  readonly outcome:
    'idle' | 'pending' | 'selected' | 'cancelled' | 'read' | 'failed';
  readonly battery?: number;
  readonly errorName?: string;
}

function readApplicationState(page: Page): Promise<ApplicationState> {
  return page.evaluate(
    () =>
      (globalThis as unknown as { readonly fixtureState: ApplicationState })
        .fixtureState,
  );
}

function createSensor(bluetooth: BluetoothLab): Promise<PeripheralHandle> {
  return bluetooth.createPeripheral({
    address: '09:09:09:09:09:14',
    name: 'Held Battery Sensor',
    advertisement: { rssi: -42 },
    services: [
      {
        uuid: applicationServiceUuid,
        characteristics: [
          {
            uuid: applicationCharacteristicUuid,
            properties: ['read'],
            initialValue: [55],
          },
        ],
      },
    ],
  });
}

async function startJourney(
  bluetooth: BluetoothLab,
  page: Page,
  sensor: PeripheralHandle,
): Promise<void> {
  const promptPromise = bluetooth.waitForDevicePrompt();
  await page
    .getByRole('button', { name: 'Connect and read fixture sensor' })
    .click();
  await (await promptPromise).select(sensor);
}

test.describe.serial('held GATT responses', () => {
  test('keeps a read in flight until the test releases it', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const battery = sensor.characteristic(
      applicationServiceUuid,
      applicationCharacteristicUuid,
    );
    const held = battery.reads.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();

    // The application is now awaiting readValue(): its loading state is
    // observable for as long as the test keeps the read held.
    expect(await readApplicationState(page)).toEqual({ outcome: 'pending' });
    await expect(page.getByTestId('battery')).toHaveText('--');
    expect(battery.operations()).toEqual([]);

    await held.release(bytes([42]));
    await expect(page.getByTestId('battery')).toHaveText('42%');
    expect(battery.operations()).toMatchObject([
      {
        request: { type: 'read' },
        response: { type: 'read', result: 'success', data: bytes([42]) },
        responseSource: 'held',
        responseDelivery: 'succeeded',
      },
    ]);
  });

  test('rejects the application read when released with an ATT error', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const battery = sensor.characteristic(
      applicationServiceUuid,
      applicationCharacteristicUuid,
    );
    const held = battery.reads.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();
    await held.releaseError('read-not-permitted');

    await expect
      .poll(() => readApplicationState(page))
      .toEqual({ outcome: 'failed', errorName: 'NotSupportedError' });
    expect(battery.operations()).toMatchObject([
      {
        response: {
          type: 'read',
          result: 'error',
          error: 'read-not-permitted',
        },
        responseSource: 'held',
      },
    ]);
  });

  test('holds the connection, then continues with default responses', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const held = sensor.connection.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();
    expect(await readApplicationState(page)).toEqual({ outcome: 'pending' });

    await held.release();
    await expect(page.getByTestId('battery')).toHaveText('55%');
    expect(sensor.operations()).toMatchObject([
      { request: { type: 'connection' }, responseSource: 'held' },
      { request: { type: 'discovery' }, responseSource: 'default' },
    ]);
  });

  test('disposes cleanly while a response is still held', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const held = sensor
      .characteristic(applicationServiceUuid, applicationCharacteristicUuid)
      .reads.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();
    await bluetooth.dispose();

    expect(() => held.release()).toThrowError(
      expect.objectContaining({ code: 'BLUETOOTH_BACKEND_STOPPED' }),
    );
    expect(page.isClosed()).toBe(false);
    // The stop answered the held read, so the application is not left waiting.
    await expect
      .poll(() => readApplicationState(page), { timeout: 5_000 })
      .toEqual({ outcome: 'failed', errorName: 'NotSupportedError' });
  });

  test('disposing during a held discovery settles the application and keeps the record', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const held = sensor.discovery.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();
    expect(await readApplicationState(page)).toEqual({ outcome: 'pending' });
    await bluetooth.dispose();

    // Chromium settles an unsuccessful discovery only on disconnection, which
    // the stop sends before disabling emulation.
    await expect
      .poll(() => readApplicationState(page), { timeout: 5_000 })
      .toEqual({ outcome: 'failed', errorName: 'NetworkError' });
    expect(sensor.operations()).toEqual([
      expect.objectContaining({
        request: { type: 'connection' },
        responseDelivery: 'succeeded',
      }),
      {
        sequence: 2,
        request: { type: 'discovery' },
        response: {
          result: 'error',
          error: 'remote-user-terminated-connection',
        },
        responseSource: 'held',
        responseDelivery: 'cancelled',
        cancellationReason: 'backend-stopping',
      },
    ]);
    expect(() => held.release()).toThrowError(
      expect.objectContaining({ code: 'BLUETOOTH_BACKEND_STOPPED' }),
    );
  });

  test('disconnecting during a held read fails the read, then the journey repeats', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(applicationUrl);
    const sensor = await createSensor(bluetooth);
    const battery = sensor.characteristic(
      applicationServiceUuid,
      applicationCharacteristicUuid,
    );
    const held = battery.reads.queueHold();

    await startJourney(bluetooth, page, sensor);
    await held.waitForRequest();
    await sensor.disconnect();

    // GattLab answers the held read before disconnecting, so the
    // application's promise settles instead of hanging.
    await expect
      .poll(() => readApplicationState(page))
      .toEqual({ outcome: 'failed', errorName: 'NotSupportedError' });
    expect(() => held.release(bytes([1]))).toThrowError(
      expect.objectContaining({
        code: 'BLUETOOTH_CANCELLED',
        context: expect.objectContaining({
          cancellationReason: 'peripheral-disconnected',
        }),
      }),
    );
    expect(battery.operations()).toMatchObject([
      {
        request: { type: 'read' },
        response: { type: 'read', result: 'error', error: 'unlikely-error' },
        responseSource: 'held',
        responseDelivery: 'cancelled',
        cancellationReason: 'peripheral-disconnected',
      },
    ]);

    // The same handles serve a second journey after re-advertisement.
    battery.reads.queue(bytes([42]));
    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect and read fixture sensor' })
      .click();
    const prompt = await promptPromise;
    await sensor.advertise();
    await prompt.select(sensor);
    await expect(page.getByTestId('battery')).toHaveText('42%');
    expect(battery.operations()).toHaveLength(2);
  });
});

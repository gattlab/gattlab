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
  });
});

import process from 'node:process';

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
  knownDevicesManufacturerId,
  knownDevicesPath,
} from './support/application-server.js';

// On the pinned Chromium, getDevices() and watchAdvertisements() exist only
// with the experimental web platform features switch. The switch enables more
// than these two methods, so only this file runs with it.
const webBluetoothArgs =
  process.platform === 'linux' ? ['--enable-features=WebBluetooth'] : [];

test.use({
  launchOptions: {
    args: [...webBluetoothArgs, '--enable-experimental-web-platform-features'],
  },
});

interface Outcome {
  readonly outcome: string;
  readonly errorName?: string;
}

interface KnownDevicesState {
  readonly features: {
    readonly getDevices: string;
    readonly watchAdvertisements: string;
  };
  readonly choice: Outcome & { readonly id?: string };
  readonly listing: Outcome & {
    readonly devices?: readonly {
      readonly id: string;
      readonly name: string | null;
      readonly isChosenObject: boolean;
    }[];
  };
  readonly watch: Outcome & { readonly watching?: boolean };
  readonly advertisements: readonly unknown[];
  readonly connection: Outcome & { readonly value?: number };
}

function readKnownState(page: Page): Promise<KnownDevicesState> {
  return page.evaluate(
    () =>
      (globalThis as unknown as { readonly knownState: KnownDevicesState })
        .knownState,
  );
}

function createKnownSensor(bluetooth: BluetoothLab): Promise<PeripheralHandle> {
  return bluetooth.createPeripheral({
    address: '0B:0B:0B:0B:0B:01',
    name: 'Known sensor',
    advertisement: {
      rssi: -51,
      name: 'Known sensor advertisement',
      serviceUuids: [applicationServiceUuid],
      appearance: 832,
      txPower: -7,
      manufacturerData: [
        { companyId: knownDevicesManufacturerId, data: bytes([1, 2, 3]) },
        // Not in the application's optionalManufacturerData.
        { companyId: 0x004c, data: bytes([9]) },
      ],
    },
    services: [
      {
        uuid: applicationServiceUuid,
        characteristics: [
          { uuid: applicationCharacteristicUuid, properties: ['read'] },
        ],
      },
    ],
  });
}

async function chooseKnownSensor(
  bluetooth: BluetoothLab,
  page: Page,
  sensor: PeripheralHandle,
): Promise<string> {
  const promptPromise = bluetooth.waitForDevicePrompt();
  await page.getByRole('button', { name: 'Choose known sensor' }).click();
  await (await promptPromise).select(sensor);
  await expect
    .poll(async () => (await readKnownState(page)).choice.outcome)
    .toBe('selected');
  const { id } = (await readKnownState(page)).choice;
  if (id === undefined) throw new TypeError('Expected a chosen device id.');
  return id;
}

async function listKnownDevices(
  page: Page,
): Promise<KnownDevicesState['listing']> {
  await page.getByRole('button', { name: 'List known devices' }).click();
  await expect
    .poll(async () => (await readKnownState(page)).listing.outcome)
    .not.toBe('pending');
  return (await readKnownState(page)).listing;
}

// Opens a chooser that filters by the sensor's name, cancels it, and returns the
// ids that it listed.
async function listByName(
  bluetooth: BluetoothLab,
  page: Page,
): Promise<string[]> {
  const promptPromise = bluetooth.waitForDevicePrompt();
  const request = page.evaluate(() =>
    (
      navigator as unknown as {
        readonly bluetooth: {
          requestDevice(options: object): Promise<unknown>;
        };
      }
    ).bluetooth
      .requestDevice({ filters: [{ name: 'Known sensor' }] })
      .then(
        () => 'selected',
        (error: Error) => error.name,
      ),
  );
  const prompt = await promptPromise;
  await prompt.cancel();
  expect(await request).toBe('NotFoundError');
  return prompt.devices.map(({ id }) => id);
}

test.describe.serial('known devices under emulation', () => {
  test('exposes neither method without the experimental switch', async ({
    applicationUrl,
    playwright,
  }) => {
    const browser = await playwright.chromium.launch({
      headless: true,
      args: webBluetoothArgs,
    });
    try {
      const page = await browser.newPage();
      await page.goto(`${applicationUrl}${knownDevicesPath}`);
      expect((await readKnownState(page)).features).toEqual({
        getDevices: 'undefined',
        watchAdvertisements: 'undefined',
      });
    } finally {
      await browser.close();
    }
  });

  test('returns the chosen device from getDevices() in the same document', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(`${applicationUrl}${knownDevicesPath}`);
    const sensor = await createKnownSensor(bluetooth);
    expect((await readKnownState(page)).features).toEqual({
      getDevices: 'function',
      watchAdvertisements: 'function',
    });
    // Every test has a new BrowserContext, which starts without permissions.
    expect(await listKnownDevices(page)).toEqual({
      outcome: 'listed',
      devices: [],
    });

    const chosenId = await chooseKnownSensor(bluetooth, page, sensor);

    expect(await listKnownDevices(page)).toEqual({
      outcome: 'listed',
      devices: [{ id: chosenId, name: 'Known sensor', isChosenObject: true }],
    });
    expect(sensor.operations()).toEqual([]);
  });

  test('reconnects from a second document after a watched advertisement without a chooser', async ({
    applicationUrl,
    bluetooth,
    context,
    page,
  }) => {
    const url = `${applicationUrl}${knownDevicesPath}`;
    await page.goto(url);
    const sensor = await createKnownSensor(bluetooth);
    const level = sensor.characteristic(
      applicationServiceUuid,
      applicationCharacteristicUuid,
    );
    level.reads.queue(bytes([42]));
    const chosenId = await chooseKnownSensor(bluetooth, page, sensor);

    // The permission belongs to the BrowserContext, so a second page of the
    // same context stands in for the application's next visit. Reloading the
    // fixture page would destroy the emulated adapter instead. The page stays
    // open until the context closes, after the lab has been disposed.
    const nextVisit = await context.newPage();
    await nextVisit.goto(url);
    expect(await listKnownDevices(nextVisit)).toEqual({
      outcome: 'listed',
      devices: [{ id: chosenId, name: 'Known sensor', isChosenObject: false }],
    });

    await nextVisit.getByRole('button', { name: 'Watch known device' }).click();
    await expect
      .poll(async () => (await readKnownState(nextVisit)).watch)
      .toEqual({ outcome: 'watching', watching: true });
    await sensor.advertise();
    // Chromium delivers RSSI, transmit power, service UUIDs and the
    // manufacturer data that requestDevice() allowed, but neither the
    // advertised name nor the appearance (0xffc0 means "not present").
    await expect
      .poll(async () => (await readKnownState(nextVisit)).advertisements)
      .toEqual([
        {
          deviceId: chosenId,
          name: null,
          rssi: -51,
          txPower: -7,
          appearance: 0xffc0,
          uuids: [applicationServiceUuid],
          manufacturerData: [[knownDevicesManufacturerId, [1, 2, 3]]],
        },
      ]);
    expect(sensor.operations()).toEqual([]);

    await nextVisit
      .getByRole('button', { name: 'Connect and read known device' })
      .click();
    await expect
      .poll(async () => (await readKnownState(nextVisit)).connection)
      .toEqual({ outcome: 'read', value: 42 });
    await level.expectRead();
    expect(sensor.operations()).toMatchObject([
      { request: { type: 'connection' }, responseSource: 'default' },
      { request: { type: 'discovery' }, responseSource: 'default' },
    ]);
    expect(level.operations()).toMatchObject([
      { request: { type: 'read' }, responseSource: 'queued' },
    ]);
  });

  test('loses the name for later choosers only when an advertisement is watched', async ({
    applicationUrl,
    bluetooth,
    page,
  }) => {
    await page.goto(`${applicationUrl}${knownDevicesPath}`);
    const sensor = await createKnownSensor(bluetooth);
    await chooseKnownSensor(bluetooth, page, sensor);

    await sensor.advertise();
    expect(await listByName(bluetooth, page)).toEqual([sensor.address]);

    await listKnownDevices(page);
    await page.getByRole('button', { name: 'Watch known device' }).click();
    await expect
      .poll(async () => (await readKnownState(page)).watch.outcome)
      .toBe('watching');
    await sensor.advertise();
    expect(await listByName(bluetooth, page)).toEqual([]);
  });
});

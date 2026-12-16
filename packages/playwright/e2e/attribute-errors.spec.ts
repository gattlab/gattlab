import type { Page } from '@playwright/test';
import { attErrorNames } from '@gattlab/core';

import type { BluetoothLab } from '../src/index.js';
import { expect, publicTest as test } from './fixtures.js';

const operations = [
  'characteristic read',
  'characteristic write',
  'subscription',
  'descriptor read',
  'descriptor write',
] as const;

type Operation = (typeof operations)[number];

// "Connect" chooses a device and finds its attributes once. attempt() then
// runs one operation and returns "resolved" or the name of the exception.
const application = `<!doctype html>
<button type="button">Connect</button>
<output data-testid="status">idle</output>
<script>
  const value = new Uint8Array([1]);
  let run;
  document.querySelector('button').onclick = async () => {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: ['battery_service'] }],
    });
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService('battery_service');
    const level = await service.getCharacteristic('battery_level');
    const descriptor = await level.getDescriptor(0x2901);
    run = {
      'characteristic read': () => level.readValue(),
      'characteristic write': () => level.writeValueWithResponse(value),
      subscription: () => level.startNotifications(),
      unsubscription: () => level.stopNotifications(),
      'descriptor read': () => descriptor.readValue(),
      'descriptor write': () => descriptor.writeValue(value),
    };
    document.querySelector('output').textContent = 'connected';
  };
  window.attempt = (operation) =>
    run[operation]().then(
      () => 'resolved',
      (error) => error.name,
    );
</script>`;

async function connect(page: Page, url: string, bluetooth: BluetoothLab) {
  await page.route(url, (route) =>
    route.fulfill({ contentType: 'text/html', body: application }),
  );
  await page.goto(url);
  const peripheral = await bluetooth.createPeripheral({
    address: '70:80:00:00:00:03',
    name: 'Protected sensor',
    services: [
      {
        uuid: '180f',
        characteristics: [
          {
            uuid: '2a19',
            properties: ['read', 'write', 'notify'],
            initialValue: [73],
            descriptors: [
              { uuid: '2901', initialValue: [0] },
              { uuid: '2902', initialValue: [0, 0] },
            ],
          },
        ],
      },
    ],
  });
  const prompted = bluetooth.waitForDevicePrompt();
  await page.getByRole('button', { name: 'Connect' }).click();
  await (await prompted).select(peripheral);
  await expect(page.getByTestId('status')).toHaveText('connected');
  return peripheral;
}

function attempt(
  page: Page,
  operation: Operation | 'unsubscription',
): Promise<string> {
  return page.evaluate(
    (name) =>
      (
        globalThis as unknown as {
          attempt(operation: string): Promise<string>;
        }
      ).attempt(name),
    operation,
  );
}

for (const operation of operations) {
  test(`every ATT name rejects a ${operation} with NotSupportedError and allows a retry`, async ({
    page,
    applicationUrl,
    bluetooth,
  }) => {
    const peripheral = await connect(page, applicationUrl, bluetooth);
    const characteristic = peripheral.characteristic('180f', '2a19');
    const descriptor = characteristic.descriptor('2901');
    const { queue, journal } = {
      'characteristic read': {
        queue: characteristic.reads,
        journal: characteristic,
      },
      'characteristic write': {
        queue: characteristic.writes,
        journal: characteristic,
      },
      subscription: {
        queue: characteristic.subscriptions,
        journal: characteristic,
      },
      'descriptor read': { queue: descriptor.reads, journal: descriptor },
      'descriptor write': { queue: descriptor.writes, journal: descriptor },
    }[operation];

    const outcomes: [string, string][] = [];
    for (const name of attErrorNames) {
      queue.queueError(name);
      outcomes.push([name, await attempt(page, operation)]);
    }
    expect(outcomes).toEqual(
      attErrorNames.map((name) => [name, 'NotSupportedError']),
    );

    // Nothing is queued now, so the same operation succeeds.
    expect(await attempt(page, operation)).toBe('resolved');
    await expect
      .poll(() =>
        journal
          .operations()
          .map(({ response }) =>
            response.result === 'error' ? response.error : response.result,
          ),
      )
      .toEqual([...attErrorNames, 'success']);
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection'),
    ).toHaveLength(1);
  });
}

test('stopNotifications() resolves in spite of every ATT name', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const peripheral = await connect(page, applicationUrl, bluetooth);
  const characteristic = peripheral.characteristic('180f', '2a19');

  const outcomes: [string, string][] = [];
  for (const name of attErrorNames) {
    expect(await attempt(page, 'subscription')).toBe('resolved');
    characteristic.unsubscriptions.queueError(name);
    outcomes.push([name, await attempt(page, 'unsubscription')]);
  }
  expect(outcomes).toEqual(attErrorNames.map((name) => [name, 'resolved']));

  // The application can't see the errors, but the journal has each of them.
  await expect
    .poll(() =>
      characteristic
        .operations()
        .filter(
          ({ request }) => request.type === 'unsubscribe-from-notifications',
        )
        .map(({ response }) =>
          response.result === 'error' ? response.error : response.result,
        ),
    )
    .toEqual([...attErrorNames]);
});

import type { Page } from '@playwright/test';
import { hciErrorNames } from '@gattlab/core';

import type { BluetoothLab } from '../src/index.js';
import { expect, publicTest as test } from './fixtures.js';

// Chooses a device once; every click on "Connect" then starts one
// gatt.connect() on that same BluetoothDevice.
const application = `<!doctype html>
<button type="button" id="choose">Choose</button>
<button type="button" id="connect">Connect</button>
<output data-testid="status">idle</output>
<script>
  const status = document.querySelector('output');
  let device;
  document.querySelector('#choose').onclick = async () => {
    device = await navigator.bluetooth.requestDevice({
      filters: [{ services: ['battery_service'] }],
    });
    device.addEventListener('gattserverdisconnected', () => {
      status.textContent = 'disconnected';
    });
    status.textContent = 'chosen';
  };
  document.querySelector('#connect').onclick = async () => {
    status.textContent = 'connecting';
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService('battery_service');
      const level = await service.getCharacteristic('battery_level');
      const value = (await level.readValue()).getUint8(0);
      status.textContent = 'read ' + String(value);
    } catch (error) {
      status.textContent = error.name;
    }
  };
</script>`;

async function chooseDevice(page: Page, url: string, bluetooth: BluetoothLab) {
  await page.route(url, (route) =>
    route.fulfill({ contentType: 'text/html', body: application }),
  );
  await page.goto(url);
  const peripheral = await bluetooth.createPeripheral({
    address: '70:80:00:00:00:02',
    name: 'Retry sensor',
    services: [
      {
        uuid: '180f',
        characteristics: [
          { uuid: '2a19', properties: ['read'], initialValue: [73] },
        ],
      },
    ],
  });
  const prompted = bluetooth.waitForDevicePrompt();
  await page.getByRole('button', { name: 'Choose' }).click();
  await (await prompted).select(peripheral);
  await expect(page.getByTestId('status')).toHaveText('chosen');
  return peripheral;
}

for (const name of hciErrorNames) {
  test(`HCI ${name} rejects gatt.connect() with NetworkError and allows a retry`, async ({
    page,
    applicationUrl,
    bluetooth,
  }) => {
    const peripheral = await chooseDevice(page, applicationUrl, bluetooth);
    const status = page.getByTestId('status');
    const connect = page.getByRole('button', { name: 'Connect' });

    peripheral.connection.queueError(name);
    await connect.click();
    await expect(status).toHaveText('NetworkError');

    await connect.click();
    await expect(status).toHaveText('read 73');
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection'),
    ).toMatchObject([
      { response: { result: 'error', error: name }, responseSource: 'queued' },
      { response: { result: 'success' }, responseSource: 'default' },
    ]);
  });
}

test('a dropped device reconnects without a chooser or an advertisement', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const peripheral = await chooseDevice(page, applicationUrl, bluetooth);
  const status = page.getByTestId('status');
  const connect = page.getByRole('button', { name: 'Connect' });

  await connect.click();
  await expect(status).toHaveText('read 73');
  await peripheral.disconnect();
  await expect(status).toHaveText('disconnected');

  await connect.click();
  await expect(status).toHaveText('read 73');
  expect(
    peripheral
      .operations()
      .filter(({ request }) => request.type === 'connection'),
  ).toHaveLength(2);
});

import { attErrorNames } from '@gattlab/core';

import { expect, publicTest as test } from './fixtures.js';

// "Connect" chooses a device and finds its characteristic once; every click on
// "Read" or "Write" then starts one operation on that same connection.
const application = `<!doctype html>
<button type="button" id="connect">Connect</button>
<button type="button" id="read">Read</button>
<button type="button" id="write">Write</button>
<output data-testid="status">idle</output>
<script>
  const status = document.querySelector('output');
  let level;
  document.querySelector('#connect').onclick = async () => {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: ['battery_service'] }],
    });
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService('battery_service');
    level = await service.getCharacteristic('battery_level');
    status.textContent = 'connected';
  };
  async function run(operation) {
    status.textContent = 'waiting';
    try {
      await operation();
      status.textContent = 'resolved';
    } catch (error) {
      status.textContent = error.name;
    }
  }
  document.querySelector('#read').onclick = () => run(() => level.readValue());
  document.querySelector('#write').onclick = () =>
    run(() => level.writeValueWithResponse(new Uint8Array([1])));
</script>`;

for (const operation of ['read', 'write'] as const) {
  test(`every ATT name rejects a characteristic ${operation} with NotSupportedError and allows a retry`, async ({
    page,
    applicationUrl,
    bluetooth,
  }) => {
    await page.route(applicationUrl, (route) =>
      route.fulfill({ contentType: 'text/html', body: application }),
    );
    await page.goto(applicationUrl);
    const peripheral = await bluetooth.createPeripheral({
      address: '70:80:00:00:00:03',
      name: 'Protected sensor',
      services: [
        {
          uuid: '180f',
          characteristics: [
            { uuid: '2a19', properties: ['read', 'write'], initialValue: [73] },
          ],
        },
      ],
    });
    const status = page.getByTestId('status');
    const prompted = bluetooth.waitForDevicePrompt();
    await page.getByRole('button', { name: 'Connect' }).click();
    await (await prompted).select(peripheral);
    await expect(status).toHaveText('connected');

    const level = peripheral.characteristic('180f', '2a19');
    const queue = operation === 'read' ? level.reads : level.writes;
    const start = page.getByRole('button', {
      name: operation === 'read' ? 'Read' : 'Write',
    });
    for (const name of attErrorNames) {
      queue.queueError(name);
      await start.click();
      await expect(status, name).toHaveText('NotSupportedError');
    }

    // Nothing is queued now, so the same operation succeeds.
    await start.click();
    await expect(status).toHaveText('resolved');
    await expect
      .poll(() =>
        level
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

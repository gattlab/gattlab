import { bytes, expect, test } from '@gattlab/playwright';

import {
  firmwareCharacteristicUuid,
  serviceUuid,
  writePayload,
} from '../app/dist/bluetooth-profile.js';
import {
  createProbePeripheral,
  createSecondProbePeripheral,
  startApplication,
  stopApplication,
} from './probe-support.js';

let application: Awaited<ReturnType<typeof startApplication>>;

test.beforeAll(async () => {
  application = await startApplication();
});

test.afterAll(async () => {
  if (application !== undefined) await stopApplication(application);
});

test.describe.serial('Vanilla JavaScript application', () => {
  test('1: selects, connects, discovers, reads, and writes', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queue(bytes([87]));
    const writePromise = io.waitForWrite();

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    await (await promptPromise).select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('ready');
    await expect(page.getByTestId('battery')).toHaveText('87%');
    await expect(page.getByTestId('written')).toHaveText(
      writePayload.join(','),
    );
    await io.expectRead();
    await expect(writePromise).resolves.toEqual({
      data: bytes(writePayload),
      writeType: 'with-response',
    });
    expect(peripheral.operations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          request: { type: 'connection' },
          response: { result: 'success' },
          responseDelivery: 'succeeded',
        }),
        expect.objectContaining({
          request: { type: 'discovery' },
          response: { result: 'success' },
          responseDelivery: 'succeeded',
        }),
      ]),
    );
  });

  test('2: handles chooser cancellation as NotFoundError', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    await createProbePeripheral(bluetooth);

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Open chooser for cancellation' })
      .click();
    const prompt = await promptPromise;
    expect(prompt.settled).toBe(false);
    await prompt.cancel();
    expect(prompt.settled).toBe(true);

    await expect(page.getByTestId('status')).toHaveText('chooser-error');
    await expect(page.getByTestId('error-name')).toHaveText('NotFoundError');
  });

  test('3: surfaces a scripted ATT read failure in the application', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queueError('read-not-permitted');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    await (await promptPromise).select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('operation-error');
    await expect(page.getByTestId('error-name')).toHaveText(
      'NotSupportedError',
    );
    expect(io.operations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          request: { type: 'read' },
          response: {
            type: 'read',
            result: 'error',
            error: 'read-not-permitted',
          },
          responseSource: 'queued',
          responseDelivery: 'succeeded',
        }),
      ]),
    );
  });

  test('4: observes a scripted GATT disconnect', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queue(bytes([87]));
    const writePromise = io.waitForWrite();

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    await (await promptPromise).select(peripheral);
    await expect(page.getByTestId('status')).toHaveText('ready');
    await writePromise;

    await peripheral.disconnect();
    await expect(page.getByTestId('status')).toHaveText('disconnected');
  });

  test('5: reports an absent adapter as unavailable', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    await bluetooth.adapter.setState('absent');

    await page
      .getByRole('button', { name: 'Check adapter availability' })
      .click();

    await expect(page.getByTestId('status')).toHaveText('unavailable');
    await expect(page.getByTestId('error-name')).toHaveText('--');
  });

  test('7a: completes native subscription and unsubscription handshakes', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, notification } = await createProbePeripheral(bluetooth);

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Subscribe to notifications' })
      .click();
    await (await promptPromise).select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('subscribed');
    await notification.expectSubscription();
    await page
      .getByRole('button', { name: 'Unsubscribe from notifications' })
      .click();
    await expect(page.getByTestId('status')).toHaveText('unsubscribed');
    await notification.expectUnsubscription();
    expect(notification.operations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          request: { type: 'subscribe-to-notifications' },
          response: {
            type: 'subscribe-to-notifications',
            result: 'success',
          },
        }),
        expect.objectContaining({
          request: { type: 'unsubscribe-from-notifications' },
          response: {
            type: 'unsubscribe-from-notifications',
            result: 'success',
          },
        }),
      ]),
    );
  });

  test('7b: surfaces a scripted ATT subscription failure', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, notification } = await createProbePeripheral(bluetooth);
    notification.subscriptions.queueError('unlikely-error');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Subscribe to notifications' })
      .click();
    await (await promptPromise).select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('subscription-error');
    await expect(page.getByTestId('error-name')).toHaveText(
      'NotSupportedError',
    );
    expect(notification.operations()).toEqual([
      expect.objectContaining({
        request: { type: 'subscribe-to-notifications' },
        response: {
          type: 'subscribe-to-notifications',
          result: 'error',
          error: 'unlikely-error',
        },
        responseSource: 'queued',
        responseDelivery: 'succeeded',
      }),
    ]);
  });

  test('8: reconnects and reads a new value after explicit re-advertisement', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queue(bytes([87]));
    io.reads.queue(bytes([42]));
    const firstWrite = io.waitForWrite();

    const firstPromptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    await (await firstPromptPromise).select(peripheral);
    await expect(page.getByTestId('status')).toHaveText('ready');
    await expect(page.getByTestId('battery')).toHaveText('87%');
    await firstWrite;

    await peripheral.disconnect();
    await expect(page.getByTestId('status')).toHaveText('disconnected');

    const secondWrite = io.waitForWrite();
    const secondPromptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    const secondPrompt = await secondPromptPromise;
    expect(secondPrompt.devices).toEqual([]);
    await peripheral.advertise();
    expect(secondPrompt.devices).toEqual([
      { id: peripheral.address, name: '' },
    ]);
    await secondPrompt.select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('ready');
    await expect(page.getByTestId('battery')).toHaveText('42%');
    await secondWrite;
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection'),
    ).toHaveLength(2);
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'discovery'),
    ).toHaveLength(2);
  });

  test('9: selects the intended device when two candidates offer the service', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { io: firstIo } = await createProbePeripheral(bluetooth);
    const { peripheral: second, io: secondIo } =
      await createSecondProbePeripheral(bluetooth);
    firstIo.reads.queue(bytes([87]));
    secondIo.reads.queue(bytes([13]));

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    const prompt = await promptPromise;
    expect(prompt.devices).toHaveLength(2);
    await prompt.select(second);

    await expect(page.getByTestId('status')).toHaveText('ready');
    await expect(page.getByTestId('battery')).toHaveText('13%');
    await secondIo.expectRead();
    expect(firstIo.operations()).toEqual([]);
  });

  test('10: keeps the successful read when the follow-up write is rejected', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queue(bytes([87]));
    io.writes.queueError('write-not-permitted');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    await (await promptPromise).select(peripheral);

    await expect(page.getByTestId('status')).toHaveText('operation-error');
    await expect(page.getByTestId('battery')).toHaveText('87%');
    await expect(page.getByTestId('written')).toHaveText('--');
    await expect(page.getByTestId('error-name')).toHaveText(
      'NotSupportedError',
    );
    expect(io.operations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          request: { type: 'read' },
          response: { type: 'read', result: 'success', data: bytes([87]) },
        }),
        expect.objectContaining({
          request: expect.objectContaining({ type: 'write' }),
          response: {
            type: 'write',
            result: 'error',
            error: 'write-not-permitted',
          },
          responseSource: 'queued',
        }),
      ]),
    );
  });

  test('11: reports an unsubscribe attempt after the device disconnected', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, notification } = await createProbePeripheral(bluetooth);

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Subscribe to notifications' })
      .click();
    await (await promptPromise).select(peripheral);
    await expect(page.getByTestId('status')).toHaveText('subscribed');
    await notification.expectSubscription();

    await peripheral.disconnect();
    await expect(page.getByTestId('status')).toHaveText('disconnected');

    await page
      .getByRole('button', { name: 'Unsubscribe from notifications' })
      .click();
    await expect(page.getByTestId('status')).toHaveText('unsubscription-error');
    await expect(page.getByTestId('error-name')).toHaveText('NetworkError');
    expect(
      notification
        .operations()
        .filter(
          ({ request }) => request.type === 'unsubscribe-from-notifications',
        ),
    ).toEqual([]);
  });

  test('12: shows the connecting state while a reconnect is held', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    io.reads.queue(bytes([87]));
    io.reads.queue(bytes([42]));
    const connect = page.getByRole('button', {
      name: 'Connect, read, and write',
    });
    const status = page.getByTestId('status');
    const battery = page.getByTestId('battery');

    const firstPrompt = bluetooth.waitForDevicePrompt();
    await connect.click();
    await (await firstPrompt).select(peripheral);
    await expect(status).toHaveText('ready');
    await expect(battery).toHaveText('87%');
    await io.expectRead();
    await peripheral.disconnect();
    await expect(status).toHaveText('disconnected');

    const held = peripheral.connection.queueHold();
    const secondPrompt = bluetooth.waitForDevicePrompt();
    await connect.click();
    const prompt = await secondPrompt;
    await peripheral.advertise();
    await prompt.select(peripheral);
    await held.waitForRequest();
    await expect(status).toHaveText('connecting');
    await expect(battery).toHaveText('87%');
    expect(
      io.operations().filter(({ request }) => request.type === 'read'),
    ).toHaveLength(1);

    await held.release();
    await expect(status).toHaveText('ready');
    await expect(battery).toHaveText('42%');
  });

  test('13: keeps a held subscription pending, then fails it with a named ATT error', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, notification } = await createProbePeripheral(bluetooth);
    const held = notification.subscriptions.queueHold();
    const subscribe = page.getByRole('button', {
      name: 'Subscribe to notifications',
    });
    const status = page.getByTestId('status');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await subscribe.click();
    await (await promptPromise).select(peripheral);
    await held.waitForRequest();
    await expect(status).toHaveText('subscribing');
    // A held operation enters the journal only once it is settled.
    expect(notification.operations()).toEqual([]);

    await held.releaseError('unlikely-error');
    await expect(status).toHaveText('subscription-error');
    await expect(page.getByTestId('error-name')).toHaveText(
      'NotSupportedError',
    );

    // The hold applied to one operation; the next subscription succeeds.
    const retryPromise = bluetooth.waitForDevicePrompt();
    await subscribe.click();
    await (await retryPromise).select(peripheral);
    await expect(status).toHaveText('subscribed');
    expect(notification.operations()).toEqual([
      expect.objectContaining({
        request: { type: 'subscribe-to-notifications' },
        response: {
          type: 'subscribe-to-notifications',
          result: 'error',
          error: 'unlikely-error',
        },
        responseSource: 'held',
        responseDelivery: 'succeeded',
      }),
      expect.objectContaining({
        request: { type: 'subscribe-to-notifications' },
        response: { type: 'subscribe-to-notifications', result: 'success' },
        responseSource: 'default',
        responseDelivery: 'succeeded',
      }),
    ]);
  });

  test('15: queues a second command until the first write is answered', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    // Each hold applies to one write, in order. If the app overlapped the two
    // writes, the second would never be held and waitForRequest() would fail.
    const firstWrite = io.writes.queueHold();
    const secondWrite = io.writes.queueHold();
    const send = page.getByRole('button', { name: 'Send command' });
    const queued = page.getByTestId('commands-queued');
    const sent = page.getByTestId('commands-sent');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await send.click();
    await (await promptPromise).select(peripheral);
    await firstWrite.waitForRequest();
    await send.click();
    await expect(queued).toHaveText('1');
    await expect(page.getByTestId('status')).toHaveText('sending-command');
    await expect(sent).toHaveText('--');
    // A held operation enters the journal only once it is settled.
    expect(io.operations()).toEqual([]);

    await firstWrite.release();
    await secondWrite.waitForRequest();
    await expect(sent).toHaveText('1');
    await expect(queued).toHaveText('0');

    await secondWrite.release();
    await expect(sent).toHaveText('1,2');
    await expect(page.getByTestId('status')).toHaveText('command-sent');
    expect(io.operations()).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({ data: bytes([0x43, 1]) }),
        responseSource: 'held',
      }),
      expect.objectContaining({
        request: expect.objectContaining({ data: bytes([0x43, 2]) }),
        responseSource: 'held',
      }),
    ]);
  });

  test('16: drops the commands waiting behind a failed one', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    const firstWrite = io.writes.queueHold();
    const send = page.getByRole('button', { name: 'Send command' });
    const queued = page.getByTestId('commands-queued');
    const status = page.getByTestId('status');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await send.click();
    await (await promptPromise).select(peripheral);
    await firstWrite.waitForRequest();
    await send.click();
    await expect(queued).toHaveText('1');

    await firstWrite.releaseError('write-not-permitted');
    await expect(status).toHaveText('command-error');
    await expect(page.getByTestId('error-name')).toHaveText(
      'NotSupportedError',
    );
    await expect(queued).toHaveText('0');

    // The next click sends the third command; the second was never written.
    await send.click();
    await expect(page.getByTestId('commands-sent')).toHaveText('3');
    await expect(status).toHaveText('command-sent');
    expect(io.operations()).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({ data: bytes([0x43, 1]) }),
        response: {
          type: 'write',
          result: 'error',
          error: 'write-not-permitted',
        },
        responseSource: 'held',
      }),
      expect.objectContaining({
        request: expect.objectContaining({ data: bytes([0x43, 3]) }),
        response: { type: 'write', result: 'success' },
        responseSource: 'default',
      }),
    ]);
  });

  test('17: reconnects after a drop, waiting longer after every failed attempt', async ({
    bluetooth,
    page,
  }) => {
    // From pauseAt() on, the app's timers run only when the test moves the
    // clock. install() alone would leave the time running.
    await page.clock.install({ time: '2026-01-01T08:00:00' });
    await page.goto(application.url);
    await page.clock.pauseAt('2026-01-01T08:01:00');
    const { peripheral } = await createProbePeripheral(bluetooth);
    const status = page.getByTestId('status');
    const attempt = page.getByTestId('reconnect-attempt');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page.getByRole('button', { name: 'Stay connected' }).click();
    await (await promptPromise).select(peripheral);
    await expect(status).toHaveText('connected');

    const first = peripheral.connection.queueHold();
    const second = peripheral.connection.queueHold();
    await peripheral.disconnect();
    await expect(status).toHaveText('waiting-to-reconnect');
    await expect(attempt).toHaveText('1 of 3');

    await page.clock.fastForward(999);
    await expect(status).toHaveText('waiting-to-reconnect');
    await page.clock.fastForward(1);
    await first.waitForRequest();
    await expect(status).toHaveText('reconnecting');
    await first.releaseError('connection-failed-to-be-established');
    await expect(attempt).toHaveText('2 of 3');
    await expect(status).toHaveText('waiting-to-reconnect');

    await page.clock.fastForward(1_999);
    await expect(status).toHaveText('waiting-to-reconnect');
    await page.clock.fastForward(1);
    await second.waitForRequest();
    await expect(status).toHaveText('reconnecting');
    await second.releaseError('connection-timeout');
    await expect(attempt).toHaveText('3 of 3');
    await expect(status).toHaveText('waiting-to-reconnect');

    await page.clock.fastForward(4_000);
    await expect(status).toHaveText('connected');
    await expect(page.getByTestId('error-name')).toHaveText('--');
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection'),
    ).toEqual([
      expect.objectContaining({
        response: { result: 'success' },
        responseSource: 'default',
      }),
      expect.objectContaining({
        response: {
          result: 'error',
          error: 'connection-failed-to-be-established',
        },
        responseSource: 'held',
      }),
      expect.objectContaining({
        response: { result: 'error', error: 'connection-timeout' },
        responseSource: 'held',
      }),
      expect.objectContaining({
        response: { result: 'success' },
        responseSource: 'default',
      }),
    ]);
  });

  test('18: gives up after the last failed reconnect attempt', async ({
    bluetooth,
    page,
  }) => {
    await page.clock.install({ time: '2026-01-01T08:00:00' });
    await page.goto(application.url);
    await page.clock.pauseAt('2026-01-01T08:01:00');
    const { peripheral } = await createProbePeripheral(bluetooth);
    const status = page.getByTestId('status');
    const attempt = page.getByTestId('reconnect-attempt');

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page.getByRole('button', { name: 'Stay connected' }).click();
    await (await promptPromise).select(peripheral);
    await expect(status).toHaveText('connected');

    for (let count = 0; count < 3; count += 1)
      peripheral.connection.queueError('connection-timeout');
    await peripheral.disconnect();
    await expect(attempt).toHaveText('1 of 3');
    // Await each result before moving the clock again: the next delay starts
    // only after the app has handled the error.
    await page.clock.fastForward(1_000);
    await expect(attempt).toHaveText('2 of 3');
    await page.clock.fastForward(2_000);
    await expect(attempt).toHaveText('3 of 3');
    await page.clock.fastForward(4_000);
    await expect(status).toHaveText('reconnect-error');
    await expect(page.getByTestId('error-name')).toHaveText('NetworkError');

    // Nothing is left to run: a fourth attempt would succeed and show.
    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('reconnect-error');
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection')
        .map(({ response }) => response.result),
    ).toEqual(['success', 'error', 'error', 'error']);
  });

  test('19: shows the reconnect status after the same device is chosen twice', async ({
    bluetooth,
    page,
  }) => {
    await page.clock.install({ time: '2026-01-01T08:00:00' });
    await page.goto(application.url);
    await page.clock.pauseAt('2026-01-01T08:01:00');
    const { peripheral } = await createProbePeripheral(bluetooth);
    const status = page.getByTestId('status');

    for (let choice = 0; choice < 2; choice += 1) {
      const promptPromise = bluetooth.waitForDevicePrompt();
      await page.getByRole('button', { name: 'Stay connected' }).click();
      await (await promptPromise).select(peripheral);
      await expect(status).toHaveText('connected');
    }

    // The clock is paused, so the app stays in its first delay.
    await peripheral.disconnect();
    await expect(page.getByTestId('reconnect-attempt')).toHaveText('1 of 3');
    await expect(status).toHaveText('waiting-to-reconnect');

    await page.clock.fastForward(1_000);
    await expect(status).toHaveText('connected');
  });

  test('20: asks to check the pairing after a refused read, then reads on the second try', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral } = await createProbePeripheral(bluetooth);
    const firmware = peripheral.characteristic(
      serviceUuid,
      firmwareCharacteristicUuid,
    );
    const read = page.getByRole('button', { name: 'Read protected value' });
    const status = page.getByTestId('status');
    const value = page.getByTestId('firmware');

    const refused = firmware.reads.queueHold();
    const promptPromise = bluetooth.waitForDevicePrompt();
    await read.click();
    await (await promptPromise).select(peripheral);
    await refused.waitForRequest();
    await expect(status).toHaveText('reading-protected');
    await refused.releaseError('insufficient-authentication');
    await expect(status).toHaveText('check-pairing');
    await expect(value).toHaveText('--');

    await read.click();
    await expect(status).toHaveText('protected-read');
    await expect(value).toHaveText('1.0.0');
    expect(firmware.operations()).toEqual([
      expect.objectContaining({
        response: {
          type: 'read',
          result: 'error',
          error: 'insufficient-authentication',
        },
        responseSource: 'held',
      }),
      expect.objectContaining({
        response: expect.objectContaining({ result: 'success' }),
        responseSource: 'default',
      }),
    ]);
    expect(
      peripheral
        .operations()
        .filter(({ request }) => request.type === 'connection'),
    ).toHaveLength(1);
  });

  test('21: offers only the device that passes the chooser filter', async ({
    bluetooth,
    page,
  }) => {
    await page.goto(application.url);
    const { peripheral, io } = await createProbePeripheral(bluetooth);
    const other = await bluetooth.createPeripheral({
      address: '47:41:54:54:40:09',
      name: 'Battery sensor',
      services: [{ uuid: '180f' }],
    });
    io.reads.queue(bytes([87]));

    const promptPromise = bluetooth.waitForDevicePrompt();
    await page
      .getByRole('button', { name: 'Connect, read, and write' })
      .click();
    const prompt = await promptPromise;
    await prompt.select(peripheral);
    expect(prompt.devices).toEqual([{ id: peripheral.address, name: '' }]);

    await expect(page.getByTestId('status')).toHaveText('ready');
    await expect(page.getByTestId('battery')).toHaveText('87%');
    expect(other.operations()).toEqual([]);
  });
});

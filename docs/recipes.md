# Recipes

Each recipe tests one common behavior of a Web Bluetooth application and points
to a sample scenario that runs it against the pinned Chromium. They use only
the public API described in [API semantics](api.md).

## Test which devices the chooser offers

The filters in `requestDevice()` decide which devices the user can choose. To
test them, create one peripheral that must pass and one that must not.

1. In each peripheral definition, set what the filter looks at: `name`,
   `manufacturerData` or the UUIDs of `services`. Chromium applies the filters to
   the definition, so the test doesn't need `advertise()`. Give every peripheral
   at least one service. Without one, `createPeripheral()` leaves it out of every
   chooser, and the test can pass although the filter is wrong.
2. Open the chooser from the application, and select the peripheral that must
   pass. If the filter leaves it out, `select()` rejects with
   `PromptDeviceNotFoundError`.
3. After `select()` resolves, assert the whole `prompt.devices` list. Before
   that, the list can be incomplete, so a missing device proves nothing. The
   candidates have an `id` that equals the peripheral's address, and an empty
   name.

The [Vanilla sample](../examples/vanilla-ts/README.md#offer-only-matching-devices)
filters by its own service. Scenario 21 adds a device with another service:

```ts
const other = await bluetooth.createPeripheral({
  address: '47:41:54:54:40:09',
  name: 'Battery sensor',
  services: [{ uuid: '180f' }],
});

const promptPromise = bluetooth.waitForDevicePrompt();
await page.getByRole('button', { name: 'Connect, read, and write' }).click();
const prompt = await promptPromise;
await prompt.select(peripheral);
expect(prompt.devices).toEqual([{ id: peripheral.address, name: '' }]);

await expect(page.getByTestId('status')).toHaveText('ready');
expect(other.operations()).toEqual([]);
```

If no device must pass, call `prompt.cancel()` instead of `select()`, and assert
that the list is empty. The application gets `NotFoundError`, as it does when the
user closes the chooser.

When several devices pass, the first list can have only some of them. Before you
select one, wait for it with `expect.poll(() => prompt.devices)`. Compare the
complete list without its order, which isn't stable.

### Names and advertisements

Don't call `advertise()` in a test of a `name` or `namePrefix` filter. On the
pinned browser, the peripheral then loses its name and no longer matches; see
[advertised data](protocol-limitations.md#chooser-filters-and-advertised-data).

## Test an application's GATT operation queue

ATT handles one request at a time, so applications usually queue their GATT
operations instead of starting a write while the previous one is unanswered.
To test such a queue, hold the first write, trigger a second action and check
that the application waits for the answer before it sends the next write.

These steps apply when both actions write to the same characteristic; for
other combinations see [below](#operations-of-another-type-or-characteristic).
Queue one hold per expected write before the first action. A hold applies to
one operation, in FIFO order:

1. Queue the holds, trigger the first action and await
   `first.waitForRequest()`.
2. Trigger the second action. Assert that the application shows it as queued.
   `operations()` is still empty, because a held operation enters the journal
   only once it is settled.
3. Release the first write, then await `second.waitForRequest()`. The second
   write reaches GattLab only now.
4. Release the second write and assert that the application shows both as sent
   and that the journal lists them in order.

Step 3 is what catches an application that does not queue. If it starts the
second write while the first is unanswered, Chromium reports that write to
GattLab, which cannot answer it separately. The response to the first write
then resolves both writes in the application, the second hold is never used,
and `second.waitForRequest()` rejects with `BLUETOOTH_TIMEOUT`. See
[overlapping characteristic operations](protocol-limitations.md#overlapping-characteristic-operations).

Scenario 15 of the [Vanilla sample](../examples/vanilla-ts/README.md#queue-commands)
sends two commands to one characteristic:

```ts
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
await expect(sent).toHaveText('--');
expect(io.operations()).toEqual([]);

await firstWrite.release();
await secondWrite.waitForRequest();
await expect(sent).toHaveText('1');

await secondWrite.release();
await expect(sent).toHaveText('1,2');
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
```

### Operations of another type or characteristic

Do not hold the second operation if it has another type or targets another
characteristic, for example a read after a write. An application that does not
queue would have both operations held at once: `operations()` shows neither,
and `second.waitForRequest()` resolves, so the test passes although the
application overlapped them.

Hold only the first operation instead. GattLab answers the second one as soon
as it arrives, without waiting for the hold. Once the application shows the
second action as queued, assert that the `operations()` of the second
operation's characteristic is still empty, then release the first operation
and assert that both complete.

## Test connection retries and backoff

An application that reconnects by itself usually waits between attempts, and
waits longer after every failure. To test it, script the failed attempts and
let the test move the application's clock, so that nothing waits in real time.

1. Before the navigation, call `page.clock.install()`. After it, call
   `page.clock.pauseAt()`: `install()` alone leaves the time running, so the
   application could start an attempt on its own.
2. Connect, then queue one hold for every attempt that fails. Holds apply in
   FIFO order, and an attempt without a queued response succeeds.
3. Call `peripheral.disconnect()`. Queue the holds before this call, because an
   application that doesn't wait can reconnect before the call returns.
4. For every failing attempt, move the clock by the delay with
   `page.clock.fastForward()` and await `waitForRequest()`. Assert what the
   application shows during the attempt, then call `releaseError()`.
5. Await what the application shows after the error before you move the clock
   again. The next delay starts only after the application handles the error.
6. Move the clock once more, and assert that the application is connected and
   that `operations()` lists every attempt in order.

To catch a delay that is too short, stop the clock 1 ms before it ends and
assert that the application is still waiting.

The application reconnects with `gatt.connect()` on the `BluetoothDevice` that
it already has, so the test needs no second chooser and no advertisement. It
sees `NetworkError` for every HCI name, so a test can't make it react
differently to two names; only the journal tells them apart. See
[error names](protocol-limitations.md#error-names-and-what-the-application-sees).

Scenario 17 of the
[Vanilla sample](../examples/vanilla-ts/README.md#reconnect-with-a-growing-delay)
fails two attempts, after delays of one and two seconds, and lets the third
succeed:

```ts
await page.clock.install({ time: '2026-01-01T08:00:00' });
await page.goto(application.url);
await page.clock.pauseAt('2026-01-01T08:01:00');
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

await page.clock.fastForward(2_000);
await second.waitForRequest();
await second.releaseError('connection-timeout');
await expect(attempt).toHaveText('3 of 3');
await expect(status).toHaveText('waiting-to-reconnect');

await page.clock.fastForward(4_000);
await expect(status).toHaveText('connected');
expect(
  peripheral
    .operations()
    .filter(({ request }) => request.type === 'connection')
    .map(({ response }) => response),
).toEqual([
  { result: 'success' },
  { result: 'error', error: 'connection-failed-to-be-established' },
  { result: 'error', error: 'connection-timeout' },
  { result: 'success' },
]);
```

### An application that gives up

If you don't need to check what the application shows during an attempt, replace
the holds with `connection.queueError()`. Scenario 18 fails all three attempts
this way. It then moves the clock by another minute and asserts that the
application still shows the error and that the journal has no fourth attempt.

## Test "pairing required" errors

Some devices refuse a read or a write until the user pairs them. To test what
your application shows then, script the refusal and let a second try succeed.
The ATT names for a refusal are `insufficient-authentication`,
`insufficient-authorization`, `insufficient-encryption` and
`insufficient-encryption-key-size`.

1. Queue a hold for the protected operation, then trigger it and await
   `waitForRequest()`. Assert what the application shows while it waits. With a
   real device, this can take as long as the user needs to pair: Chromium
   [pairs during the read or write](https://github.com/chromium/chromium/blob/160.0.8195.19/content/browser/bluetooth/README.md#secure-characteristics)
   that needs it.
2. Call `releaseError()` with one of the names, and assert that the application
   asks the user to pair the device.
3. Trigger the operation again. It succeeds, because an operation without a
   queued response does. The connection is still open, so the test needs no
   second chooser.
4. Assert that `operations()` lists the refusal and the success, and that the
   peripheral's journal has only one connection.

Scenario 20 of the
[Vanilla sample](../examples/vanilla-ts/README.md#read-a-value-that-needs-pairing)
refuses the first read of the firmware revision:

```ts
const firmware = peripheral.characteristic(
  serviceUuid,
  firmwareCharacteristicUuid,
);
const read = page.getByRole('button', { name: 'Read protected value' });
const status = page.getByTestId('status');

const refused = firmware.reads.queueHold();
const promptPromise = bluetooth.waitForDevicePrompt();
await read.click();
await (await promptPromise).select(peripheral);
await refused.waitForRequest();
await expect(status).toHaveText('reading-protected');
await refused.releaseError('insufficient-authentication');
await expect(status).toHaveText('check-pairing');

await read.click();
await expect(status).toHaveText('protected-read');
await expect(page.getByTestId('firmware')).toHaveText('1.0.0');
expect(firmware.operations().map(({ response }) => response.result)).toEqual([
  'error',
  'success',
]);
```

### What this test can't show

GattLab doesn't emulate pairing or bonding. No pairing dialog opens, and the
second try succeeds only because the test doesn't script another error.

The application can't see every refusal. `writeValueWithoutResponse()` and
`stopNotifications()` resolve in spite of a scripted error, so the application
never asks for pairing after them. Use this recipe for reads, writes with
response, subscriptions, and descriptor reads and writes.

For those operations, the name of the exception is also different from what a
real device can cause. In a GattLab test, the application gets
`NotSupportedError` for every ATT error. With a real device, it can get
`SecurityError` or `NetworkError` for a refusal; see
[error names](protocol-limitations.md#error-names-and-what-the-application-sees).
Code that asks for pairing only after those two never runs in a GattLab test.
You have two options:

- Don't check the name. The sample asks the user to check the pairing after every
  failure that leaves `device.gatt.connected` true.
- Move the check into a function, and test it without a browser, for example
  with `new DOMException('', 'SecurityError')`.

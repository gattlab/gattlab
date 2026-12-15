# Recipes

Each recipe tests one common behavior of a Web Bluetooth application and points
to a sample scenario that runs it against the pinned Chromium. They use only
the public API described in [API semantics](api.md).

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

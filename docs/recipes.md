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

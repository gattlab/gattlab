# Vanilla TypeScript Web Bluetooth sample

This sensor console uses HTML, CSS, and strict TypeScript with the real
`navigator.bluetooth` API. It shows device selection, connection and discovery,
read/write, cancellation, disconnection and reconnection, reconnection to a
known device without the chooser, a command queue, adapter availability, and
subscription/unsubscription. The application contains no test dependency.
Its tests drive it through the public GattLab fixture, installed from the
packed packages into a separate project.

For a complete consumer setup outside this workspace, use the
[general quick start](../../docs/quick-start.md). See
[API semantics](../../docs/api.md), [troubleshooting](../../docs/troubleshooting.md)
and [compatibility](../../docs/compatibility.md). Notification payloads cannot
be injected, and each Chromium process permits one active lab. The
[document-destruction limitation](../../docs/protocol-limitations.md#document-destruction-and-process-reuse)
is separate from the scripted reconnect journey shown below.

## Prerequisites

Use Node.js **26.11.1**, pnpm **12.11.2**, and the pinned Playwright **1.66.0**
with its bundled Chromium **160.0.8195.19**. Tests run headless, without BLE
hardware. On Linux, Chromium needs `--enable-features=WebBluetooth`; the test
config supplies this launch argument. Web Bluetooth requires HTTPS or localhost
and a user gesture to open the chooser.

The browser source uses exactly `@types/web-bluetooth` **0.0.22** (MIT) for Web
Bluetooth declarations, selected by `"types": ["web-bluetooth"]` in
`tsconfig.json`. The repository installs it automatically. If you copy the
application into an existing TypeScript project, add that one extra dependency:

```sh
pnpm add --save-dev --save-exact @types/web-bluetooth@0.0.22
```

Keep `strict`, `skipLibCheck: false`, and the explicit browser `types` list.
There is no bundler or framework. Node types belong to the test harness, not
the browser application.

## Run the application

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm browser:install
pnpm vanilla:build
node examples/vanilla-ts/server.mjs
```

Open `http://127.0.0.1:4173` in a Web Bluetooth-capable browser. A manual device
journey requires a real compatible peripheral; the automated tests supply the
virtual devices. Edit `src/app.ts` or `src/bluetooth-profile.ts` and rerun
`pnpm vanilla:build` to update the gitignored `dist/` JavaScript and declarations.

The server exposes only `/`, `/dist/app.js`, `/dist/bluetooth-profile.js`, and
`/styles.css`; TypeScript sources and declarations are not HTTP assets.

## Run the tests

From the repository root, after the installation above:

```sh
pnpm vanilla:probe
```

This builds the packages and the sample, packs the three packages and installs
them, with the pinned external dependencies only, into a temporary project
outside the workspace. It copies the four application assets listed above,
the tests and their Playwright config. TypeScript 6.0.3 and 5.9.3 then check
both the sample source and the tests against the installed declarations, with
`strict` and `skipLibCheck: false`, before Playwright starts.

The tests start `node app/server.mjs` with `PORT=0`, read the URL from the
first line of its output and wait for the process to exit in teardown. The
probe records every server it starts and fails if one is still running after a
Playwright run, even when all assertions passed; its own cleanup stops any
leftover server before removing the temporary project.

The probe runs, with one worker:

1. the twenty scenarios in `tests/vanilla-app.spec.ts` three times in a row
   (`--repeat-each=3`);
2. scenario 14 in `tests/vanilla-known-device.spec.ts` three times in a row, in
   the `known-device` project, which adds an experimental Chromium switch (see
   [below](#reconnect-to-a-known-device-without-the-chooser));
3. the six regression tests R1–R6 in `tests/vanilla-regression.spec.ts` once;
4. `tests/artifact-failure.spec.ts`, which fails an assertion on purpose. The
   probe checks that this assertion stays the reported failure and that four
   redacted GattLab attachments are produced.

The tests use `expect.poll` only where GattLab has no wait API (the chooser
candidates after advertising in R1), never for UI text or for an operation
that `expectRead`, `waitForWrite` or `waitForDevicePrompt` can await.

## First test: choose, connect, read, and write

The test lives in
[`vanilla-app.spec.ts`](../../tools/vanilla-app-fixtures/tests/vanilla-app.spec.ts).
Its helper in [`probe-support.ts`](../../tools/vanilla-app-fixtures/tests/probe-support.ts)
creates a peripheral with the application's service and two characteristics;
`test`, `expect`, and `bytes` come from `@gattlab/playwright`. Those support
helpers belong to this repository's test suite and are not package exports. The [quick start](../../docs/quick-start.md#4-write-the-test)
shows the same order against a minimal battery page.

Navigation establishes the secure origin before the first lab operation.
`createPeripheral()` lazily starts the fixture-owned lab; no `start()` call is
needed. Arm the chooser before clicking and select the peripheral handle, not
its name. The browser application performs the actual GATT work. The fixture
awaits disposal after the test, as specified by [fixture lifecycle](../../docs/api.md#fixture-and-adapter).

## Offer only matching devices

The application's chooser filters by its own service. Scenario 21 adds a second
peripheral that has only a battery service. The chooser offers the first
peripheral alone, and the second one's journal stays empty; see the
[chooser recipe](../../docs/recipes.md#test-which-devices-the-chooser-offers).

## Reconnect after a scripted disconnect

Scenario 8 in `vanilla-app.spec.ts` queues reads of `87` and `42`. After the first journey it awaits
`peripheral.disconnect()` and the application's `disconnected` status. For the
second journey it arms the chooser, clicks, awaits the open prompt, calls
`peripheral.advertise()`, then selects the same peripheral handle. The
peripheral definition includes `advertisement`; advertising before opening the
new chooser is insufficient on the pinned Chromium. GattLab restores the
invalidated hierarchy internally while handles and response queues survive.
See [reconnect lifecycle](../../docs/protocol-limitations.md#scripted-disconnection-and-reconnection).

## Hold a reconnect

Scenario 12 uses the same chooser and advertisement sequence after a
disconnect. Call `peripheral.connection.queueHold()` before opening the second
chooser, then await `held.waitForRequest()` after selecting the peripheral.
The app stays in `connecting` and still shows the previous value, `87%`. The
test checks that discovery has not led to a second read. After
`await held.release()`, the app reaches `ready` and displays `42%`.
See [hold a response in flight](../../docs/api.md#hold-a-response-in-flight).

## Hold a subscription

Scenario 13 calls `notification.subscriptions.queueHold()` before clicking
“Subscribe to notifications”. After `held.waitForRequest()`, the app shows
`subscribing` and `notification.operations()` is still empty: a held
operation enters the journal only once it is settled.
`held.releaseError('unlikely-error')` answers with that ATT error, and the app
shows `subscription-error` with `NotSupportedError`. A hold applies to one
operation, so the next subscription gets the default success response. The
journal records the first with `responseSource: 'held'` and the second with
`'default'`.

## Reconnect to a known device without the chooser

On load, the application looks for a device the user chose earlier with
`navigator.bluetooth.getDevices()`. If it finds one, it calls
`watchAdvertisements()` and shows `watching` under “Known device”. The first
`advertisementreceived` event shows the RSSI, for example `in range (-42 dBm)`,
and starts the same connect, read and write journey as the button, without
`requestDevice()`. The application shows `none` when no device is known, and
`unsupported` when the browser has no `getDevices()` or the known device no
`watchAdvertisements()`.

On the pinned Chromium both methods need
`--enable-experimental-web-platform-features`, which turns on every
experimental web platform feature. The test config therefore runs scenario 14
in its own `known-device` project with that switch. The `chromium` project
ignores the file and keeps the default launch arguments:

```ts
{
  name: 'known-device',
  testMatch: '**/vanilla-known-device.spec.ts',
  use: {
    ...use,
    launchOptions: {
      args: [
        ...webBluetoothArgs,
        '--enable-experimental-web-platform-features',
      ],
    },
  },
},
```

Scenario 14 in
[`vanilla-known-device.spec.ts`](../../tools/vanilla-app-fixtures/tests/vanilla-known-device.spec.ts)
first awaits `none`, so the lookup on load cannot find the device chosen
afterwards. It then chooses, connects and reads `87`, and disconnects with
`peripheral.disconnect()`. For the next visit it opens a second page in the same
BrowserContext, because the permission belongs to the context and reloading the
first page would destroy the emulated adapter. That page shows `watching`
without a chooser. After `peripheral.advertise()` it shows `in range (-42 dBm)`,
reaches `ready` with `42%`, and the journal holds a second connection and
discovery. See
[known devices](../../docs/protocol-limitations.md#known-devices-and-advertisement-watching)
for what the advertisement event carries on the pinned browser.

## Queue commands

“Send command” writes a two-byte command, `[0x43, n]`, to the IO
characteristic with response; `n` counts from 1 to 255 and starts over.
Commands go through one queue in the application: a command starts only after
the previous command was answered, however fast the user clicks. The other
buttons do not use this queue. “Queued commands” shows how many wait behind
the one in flight, and “Sent commands” lists the successful ones. The first
command opens the chooser and connects; the following ones reuse the
connection and the characteristic until a disconnection. When a command fails,
the application drops the ones waiting behind it and keeps the error visible.

Scenario 15 queues two write holds before the first click. After
`firstWrite.waitForRequest()` it clicks again: the app shows `1` queued and no
sent command, and the journal is still empty. After `firstWrite.release()` it
awaits `secondWrite.waitForRequest()`, so the second write reached GattLab only
after the first was answered. After `secondWrite.release()` the app shows
`1,2`, and the journal lists both writes in order with `responseSource:
'held'`. An application that overlapped the writes would fail at
`secondWrite.waitForRequest()`; see the
[operation queue recipe](../../docs/recipes.md#test-an-applications-gatt-operation-queue).

Scenario 16 fails the first command with `write-not-permitted` while a second
one waits. The app shows `command-error` and no queued command. The next click
sends the third command, and the journal shows that the second was never
written.

## Reconnect with a growing delay

“Stay connected” opens the chooser and connects. When the device drops the
connection, the application connects to the same device again, without the
chooser. It waits one, two and four seconds before the three attempts.
“Reconnect attempt” shows `1 of 3` and so on, and the status alternates between
`waiting-to-reconnect` and `reconnecting`. After the third failure the status is
`reconnect-error`.

Scenario 17 pauses the page's clock, so each delay passes only when the test
calls `page.clock.fastForward()`. It holds the first two attempts and fails them
with `connection-failed-to-be-established` and `connection-timeout`. One
millisecond before each of these attempts it checks that the application still
waits. The third attempt succeeds, and the journal lists all four connections;
see the
[retry recipe](../../docs/recipes.md#test-connection-retries-and-backoff).

Scenario 18 fails all three attempts with `connection-timeout`. The application
shows `reconnect-error` with `NetworkError`, and another minute on the clock
starts no fourth attempt.

Scenario 19 chooses the same device twice before the drop. Both choices return
the same `BluetoothDevice`, so the application adds one shared listener instead
of a new one each time. Otherwise the second listener would replace
`waiting-to-reconnect` with `disconnected`.

## Read a value that needs pairing

“Read protected value” reads the firmware revision, which stands for a value
that the device refuses to send until it is paired. After a failure that leaves
the connection open, the status is `check-pairing`. The next click reads again on
the same connection.

The application doesn't check the name of the exception, because the name
depends on the platform. Scenario 20 refuses the first read with
`insufficient-authentication` and lets the second one succeed; see the
[pairing recipe](../../docs/recipes.md#test-pairing-required-errors).

## Notification boundary

Subscription tests cover the native `startNotifications()` and
`stopNotifications()` handshakes and scripted ATT failures. GattLab's native
backend cannot inject notification payloads or later native
`characteristicvaluechanged` events; see [notification limitations](../../docs/protocol-limitations.md#characteristic-writes-and-subscriptions).

## Regression scenarios

The extra buttons below are covered by the regression tests R1–R6 in
[`vanilla-regression.spec.ts`](../../tools/vanilla-app-fixtures/tests/vanilla-regression.spec.ts).

### Read both characteristics (R2)

“Read both characteristics” opens one connection and reads the IO battery
value and the UTF-8 firmware revision in the same service. R2 scripts distinct
responses on each handle and checks both UI values plus exactly one connection
and one discovery.

### Read descriptor (R3, R6)

“Read descriptor” shows every byte of the IO characteristic's custom
`12345678-1234-5678-9abc-def123457004` descriptor, including zero and high bytes.
R3 checks its successful read and generic `NotSupportedError` for a scripted
ATT failure; R6 reads it successfully after a characteristic failure on the
same connection.

### Write descriptor (R3)

“Write descriptor” sends `[65, 0, 255]` to that descriptor, not to the
characteristic. R3 checks the exact descriptor payload and that no
characteristic write was recorded.

### Write without response (R4)

“Write without response” sends `[64, 80, 96]` with
`writeValueWithoutResponse()`. R4 checks its distinct write type and payload;
on the pinned Chromium the application resolves even when the lab scripts
an ATT failure, so success in the UI does not prove peripheral acceptance.

### Send ordered burst (R5)

“Send ordered burst” awaits five `writeValueWithResponse()` calls in order,
sending `[1, 161]` through `[5, 165]`, and reports the completed count. R5
starts a single sequential `waitForWrite()` collector before clicking;
parallel waiters would all observe the same next write, not five writes.

These actions reuse their connection until it is disconnected; an ATT failure
leaves it usable for the next action. R1 covers adapter availability:
`powered-off` remains available with a cancellable chooser, `absent` is
unavailable, and switching back to `powered-on` permits connection and read.

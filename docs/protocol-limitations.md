# Protocol and lifecycle limitations

GattLab drives Chromium's experimental `BluetoothEmulation` and `DeviceAccess`
DevTools protocol domains. This page lists where that layer limits what a test
can do and how GattLab behaves at those limits. Statements about "the pinned
browser" are covered by the repository's real-browser tests on Playwright
1.66.0 with Chromium 160.0.8195.19; see [compatibility](compatibility.md).

Read it together with the [quick start](quick-start.md),
[API semantics](api.md) and [troubleshooting](troubleshooting.md).

## Error names and what the application sees

Tests script errors by stable ATT and HCI names such as `read-not-permitted`.
The CDP backend maps them to Chromium's numeric codes; core exports no numeric
protocol codes.

The mapping is one-way. The application only sees the `DOMException` that Web
Bluetooth exposes, and that exception does not carry the ATT or HCI code. On
the pinned browser:

- Every ATT name rejects a characteristic read, a write with response, a
  subscription, and a descriptor read or write with the same generic
  `NotSupportedError`. The connection stays open. A
  [contract test](../packages/playwright/e2e/attribute-errors.spec.ts) covers
  each name.
- `writeValueWithoutResponse()` and `stopNotifications()` resolve in spite of a
  scripted error; see
  [characteristic writes and subscriptions](#characteristic-writes-and-subscriptions).
- Every HCI name rejects `gatt.connect()` with `NetworkError`. A
  [contract test](../packages/playwright/e2e/connection-errors.spec.ts) covers
  each name.

A real device can cause a different exception for the same ATT error. Chromium's
emulation [turns every ATT error into one failure](https://github.com/chromium/chromium/blob/160.0.8195.19/device/bluetooth/emulation/fake_remote_gatt_characteristic.cc),
but its platform backends can tell some errors apart. Chromium then
[reports](https://github.com/chromium/chromium/blob/160.0.8195.19/third_party/blink/renderer/modules/bluetooth/bluetooth_error.cc)
`SecurityError` for an operation that isn't authorized and `NetworkError` for a
device that isn't paired. GattLab can't produce these two for an ATT error, so
application code that handles only those names doesn't run in a GattLab test. The
[pairing recipe](recipes.md#test-pairing-required-errors) shows what you can
test.

Assert the outcome your application shows, and read the exact scripted error
from the handle's operation journal. A timeline entry records what GattLab
injected; it is not evidence that the browser passed the same detail on.

## Adapter availability and powered-off chooser

On the pinned browser, `getAvailability()` returns `true` for both
`powered-on` and `powered-off`, and `false` for `absent`. Availability does not
mean the adapter is powered on.

With the adapter `powered-off`, `requestDevice()` still opens a chooser that
lists registered peripherals. Cancelling it rejects the application's request
with `NotFoundError`; Chromium reports no adapter error. Switching back to
`powered-on` allows a normal connection again.

## CDP command errors

Playwright's `CDPSession.send()` does not expose the JSON-RPC error code when
Chromium rejects a command. The error message is not a stable contract, so
GattLab never infers capability support or an error category from its wording.
The transport recognizes a closed session from the session's `close` event and
reports anything else as a generic command failure that keeps the original
cause.

## Capability probe

Before a lab starts, the probe checks the page's Web Bluetooth environment and
enables, then disables, the two required protocol domains. Because the
protocol error code is unavailable, any failure counts as failure of the whole
required set, with the original cause attached for diagnostics.

The per-operation flags in the capability snapshot describe what the
repository's tests confirmed on the pinned browser. The probe does not invoke
every operation against your page. On another browser version, an experimental
command can change without the probe noticing.

## Device chooser identity and updates

In Chromium's emulation, chooser entries have empty display names and their
candidate ids equal the peripherals' normalized Bluetooth addresses. Duplicate
peripheral names are therefore valid but can never be used for selection.
After selection the application receives its own opaque `BluetoothDevice.id`;
GattLab never presents that id as a Bluetooth address.

Chromium can send several `deviceRequestPrompted` events for the same prompt as
its candidate list grows. GattLab keeps listening until the prompt is selected,
cancelled or disposed, and exposes the newest frozen candidate snapshot. To
wait for a particular candidate, wait on that snapshot instead of sleeping.
Selection is exact: the normalized address must match one current candidate,
and no match fails with `PromptDeviceNotFoundError` before any protocol command
is sent.

The order of the candidates isn't stable. Chromium reports every candidate
before it answers `select()` or `cancel()`, so `prompt.devices` is complete
after either of them resolves.

## Chooser filters and advertised data

On the pinned browser, Chromium applies the filters of `requestDevice()` to
emulated peripherals. A
[contract test](../packages/playwright/e2e/chooser-filters.spec.ts) covers
`name`, `namePrefix`, `services`, `manufacturerData` with `dataPrefix` and
`mask`, `exclusionFilters`, `acceptAllDevices` and `optionalServices`. It also
shows which services the application can use after the choice:

- `getPrimaryService()` rejects with `SecurityError` for a service that is
  neither in a filter nor in `optionalServices`.
- It rejects with `NotFoundError` for a service that the application may use but
  the device doesn't have.

When a chooser opens, the filters see the name, the manufacturer data and the
service UUIDs of the peripheral definition. A filter test therefore doesn't need
`peripheral.advertise()`, but the peripheral needs at least one service. Without
services, `createPeripheral()` doesn't announce it to Chromium, and no chooser
lists it, whatever the filter. For such a peripheral, use
`createPreconnectedPeripheral()`.

An advertisement changes what the filters see only while Chromium scans: while a
chooser is open, or while the application uses
[`watchAdvertisements()`](#known-devices-and-advertisement-watching). Later
choosers then see the changed data too:

- **Manufacturer data:** the advertised data replaces the data of the definition.
- **Service UUIDs:** the advertised UUIDs are added to those of the definition.
- **Name:** the peripheral loses its name, even if the advertisement defines one.
  Chromium
  [doesn't pass the advertised name on](https://github.com/chromium/chromium/blob/160.0.8195.19/content/browser/devtools/protocol/bluetooth_emulation_handler.cc).
  After that, `name` and `namePrefix` don't match the peripheral. If the user
  chooses it for the first time then, `BluetoothDevice.name` is `null`.

A disconnected peripheral needs an advertisement to appear in a new chooser, so
it can't return to a chooser that filters only by name. To test such an
application, reconnect with the `BluetoothDevice` that it already has; see
[scripted disconnection](#scripted-disconnection-and-reconnection).

## Discovery response completion

The `discoveryResponse: true` capability means GattLab can observe a discovery
request and answer it. It does not mean every answer settles the application's
promise.

A successful discovery response settles normally. An unsuccessful one has been
observed to leave discovery incomplete and the application's promise pending.
GattLab therefore does not wait for it indefinitely: the response call rejects
at the pending-operation deadline with `BluetoothTimeoutError` and
`knownLimitation: 'unsuccessful-discovery-does-not-settle'`. Do not rely on a
failing discovery branch in your application being reachable through
GattLab.

GattLab errors keep internal failures as their `cause`. Their diagnostic
context holds only copied, frozen JSON-like values; byte payloads are
summarized or copied into number arrays first.

## Characteristic writes and subscriptions

Chromium reports the deprecated `writeValue()` separately from the explicit
methods. GattLab keeps the three intents apart as `default-deprecated`,
`with-response` and `without-response`, and does not treat the deprecated
path as equivalent to either explicit method.

On the pinned browser, `writeValueWithoutResponse()` resolves even when the
test scripts `write-not-permitted`. GattLab still records the exact bytes and
the `without-response` intent and consumes the queued error, but the
application never receives that error. A resolved promise is therefore not
proof that a peripheral accepted the value. The application's promise can also
resolve before `waitForWrite()` does and before the write journal updates, so
assert the application outcome and the journal separately.

`stopNotifications()` also resolves for every scripted ATT name. Chromium
[passes no error to the application](https://github.com/chromium/chromium/blob/160.0.8195.19/content/browser/bluetooth/web_bluetooth_service_impl.cc)
for this operation. To check that the peripheral refused it, read the error from
`operations()`. `expectUnsubscription()` waits for a successful response only.

Subscription and unsubscription responses can be scripted, but they are only
request and response handshakes. Chromium's emulation protocol has no command
that sends a notification value, so GattLab cannot produce
`characteristicvaluechanged`.

Chromium emits subscription requests only when a notifying or indicating
characteristic has the Client Characteristic Configuration descriptor
(`0x2902`). Without it, `startNotifications()` fails natively with
`NotSupportedError` and no protocol event is emitted. Core validation
therefore rejects a `notify` or `indicate` characteristic without `0x2902`
with `missing-cccd-descriptor`.

## Advertisement scan defaults

`BluetoothEmulation.simulateAdvertisement` has been observed to stay pending
when the protocol-optional `appearance` or `txPower` field is missing. GattLab
therefore always sends both and supplies `0` for an omitted value. Explicit
values, including an explicit zero, are sent unchanged.

The substituted transmit power can reach the application in an advertisement
event. A transmit power of `0` is a real 0 dBm, so an omitted transmit power
looks the same as an explicit zero. The substituted appearance `0` means
unknown; on the pinned browser no appearance value reaches the application
(see [known devices](#known-devices-and-advertisement-watching)). The
advertisement timeline entry records `appearanceSubstituted`,
`txPowerSubstituted` and that the transmit-power substitution is visible to
the application.

## Known devices and advertisement watching

`navigator.bluetooth.getDevices()` and `BluetoothDevice.watchAdvertisements()`
let an application reconnect to a device the user chose earlier, without a new
chooser. On the pinned browser both are `undefined` unless Chromium is
launched with `--enable-experimental-web-platform-features`. That switch turns
on every experimental web platform feature, not only these two methods, so run
the tests that need it in their own Playwright project and exclude them from
the others with `testIgnore`:

```ts
{
  name: 'known-devices',
  testMatch: 'known-devices.spec.ts',
  use: {
    browserName: 'chromium',
    launchOptions: {
      args: [
        ...(process.platform === 'linux'
          ? ['--enable-features=WebBluetooth']
          : []),
        '--enable-experimental-web-platform-features',
      ],
    },
  },
},
```

No other Web Bluetooth switch, such as `WebBluetoothNewPermissionsBackend`, is
validated. With the experimental switch, the
[contract test](../packages/playwright/e2e/known-devices.spec.ts) shows on the
pinned browser:

- `getDevices()` returns nothing until a chooser selection in the same
  BrowserContext. Every Playwright test has a new context, so the test selects
  the device through the fixture's chooser first.
- After the selection, `getDevices()` returns the chosen `BluetoothDevice`
  object in the same document, and a device with the same `id` in another page
  of the same context. Use such a page as the application's next visit:
  reloading or navigating the page that used Web Bluetooth can end the lab (see
  [document destruction](#document-destruction-and-process-reuse)). Leave that
  page open; the fixture disposes the lab before the context closes.
- `watchAdvertisements()` resolves, and `peripheral.advertise()` delivers
  `advertisementreceived` with the definition's RSSI, transmit power and
  service UUIDs. Manufacturer data arrives only for company identifiers listed
  in the `requestDevice()` option `optionalManufacturerData`, as Web Bluetooth
  specifies. The event's `name` is `null` and its `appearance` is `0xFFC0`
  ("not present") whatever the advertisement defines.
- `gatt.connect()` on the known device reaches GattLab as an ordinary
  connection operation, answered by the peripheral handle's queues and default
  responses.

The
[Vanilla sample](../examples/vanilla-ts/README.md#reconnect-to-a-known-device-without-the-chooser)
runs the whole journey against an application, in its own Playwright project:
choose and connect once, disconnect, then reconnect from a second page after
`peripheral.advertise()`.

## Secondary GATT services

The protocol's `BluetoothEmulation.addService` command cannot mark a service as
primary or secondary. The core model keeps the distinction, but the CDP backend
reports `secondaryServices: false` and rejects a secondary service before
sending anything. It never silently turns a secondary service into a primary
one.

## Scripted disconnection and reconnection

After `simulateGATTDisconnection`, Chromium has been observed to drop the
peripheral from later chooser snapshots and to invalidate its service,
characteristic and descriptor ids. Registering it again or advertising does
not restore discovery on its own. GattLab therefore rebuilds the GATT hierarchy from the peripheral
definition before `peripheral.disconnect()` resolves. Public handles and their
queued responses stay the same while Chromium's internal ids change.

An application that keeps its `BluetoothDevice` can call `gatt.connect()` again
after the drop, without a chooser or an advertisement. A
[contract test](../packages/playwright/e2e/connection-errors.spec.ts) covers
this, and a [recipe](recipes.md#test-connection-retries-and-backoff) uses it.

A new `requestDevice()` chooser models a fresh scan. Arm and open the chooser
first, then call `peripheral.advertise()`, then select the same handle. The
peripheral definition must include `advertisement`. An advertisement is not a
persistent registration, so advertising before the chooser opens does not
work. The Vanilla and React sample tests run this reconnection on the pinned
browser.

On the pinned browser, disconnecting a peripheral while its connection attempt
is pending can reject `gatt.connect()` with `NetworkError`. An attempt that
never connected does not produce a second `gattserverdisconnected` event.
An overlapping `connect()` to the same peripheral can generate a duplicate
CDP request. The backend accepts one pending connection per peripheral and
CDP addresses connection responses by peripheral and operation type.
In the [Chromium contract test](../packages/cdp/test/backend.chromium.test.ts),
one response results in one successful call and one `NetworkError`.
For deterministic retries, let the previous attempt settle or explicitly
disconnect and wait for its outcome before starting another.

## Held responses

`queueHold()` leaves one operation unanswered, and GattLab sends nothing for
it until the test calls `release()` or `releaseError()`. The held operation is
exempt from `operationTimeoutMs`; a fresh deadline of the same length starts
when the response is requested. In the
[Chromium contract test](../packages/cdp/test/backend.chromium.test.ts), a
connection held for twice its operation deadline still connects the
application when the success response is finally sent. No contract test covers
much longer holds, so keep each hold as short as the assertion needs.

Before `peripheral.disconnect()` sends the disconnection, GattLab answers
every unanswered operation of that peripheral with an error. Before lab
disposal disables emulation, it does the same for every peripheral. The
application sees the resulting `DOMException`, as described in
[error names](#error-names-and-what-the-application-sees). The end-to-end tests
show this on the pinned Chromium:

- A held connection rejects `gatt.connect()` with `NetworkError`, without a
  `gattserverdisconnected` event.
- A held characteristic read rejects with `NotSupportedError`, both on
  disconnection and on disposal. After the disconnection, the same handles
  complete a new connection and read.
- A held discovery rejects with `NetworkError` on disposal. An unsuccessful
  discovery does not settle without a disconnection (see
  [discovery response completion](#discovery-response-completion)), so
  disposal also disconnects a peripheral whose discovery it answered.

GattLab cannot answer an operation that the application starts while Chromium
is processing the disconnection. `peripheral.disconnect()` reports it with
`BLUETOOTH_CONCURRENT_OPERATION` and reason `operation-raced-disconnection`.

## Overlapping characteristic operations

GattLab accepts one pending operation of each type per characteristic. If the
application starts a second write on a characteristic while the first is still
unanswered, for example held by `queueHold()`, the pinned Chromium still
reports it. GattLab cannot answer it separately: the diagnostics timeline
records `operation-concurrency-rejected`, and the journal never records the
second write. CDP addresses the response by characteristic and operation type,
so when both are `writeValueWithResponse()` calls, the response to the first
also resolves the second. The application sees two successful writes while
GattLab received one; the
[Chromium contract test](../packages/cdp/test/backend.chromium.test.ts) shows
this.

Applications usually queue their GATT operations to avoid this. The
[recipe](recipes.md#test-an-applications-gatt-operation-queue) shows how to
test such a queue.

## Simulation fidelity

GattLab exercises the Web Bluetooth behavior of Chromium's virtual adapter. It
does not simulate radio conditions, RF timing or interference, controller
scheduling, L2CAP, SMP, pairing or bonding, ATT MTU negotiation or packet
fragmentation. A passing GattLab test says something about your application's
browser-facing behavior, not about radio, timing, security procedures or the
complete Bluetooth stack.

Application-visible behavior follows the Web Bluetooth specification; browser
behavior follows the pinned Chromium version. Response codes follow the
Bluetooth Core Specification v6.3, and UUID Assigned Numbers use the
2026-08-05 list. Numeric UUID forms are supported, without free-form service
aliases. ATT and HCI scripting names stay stable when specification wording
changes. GattLab implies no affiliation with or endorsement by Bluetooth SIG.

## Document destruction and process reuse

Chromium's Bluetooth emulation is shared by the whole browser process. It can
be lost when a document that used Web Bluetooth is destroyed by navigation,
reload or page closure, including a document in another page or browser
context of the same process. Checking availability, cancelling a chooser,
selecting a device without connecting and reading over a connection all count
as use. Closing an unused page or changing only the URL hash or history does
not cause the loss. Navigation alone never ends a GattLab lab; GattLab reacts
only to loss it actually detects.

Loss is not immediate. `page.close()` resolving does not mean the loss is
already visible, and the next operation can still succeed before a later one
fails. GattLab does not poll continuously and never retries a failed
operation.

GattLab recognizes Chromium's rejection for a missing emulation binding. Before
chooser work and asynchronous handle work it also runs a short liveness check
that reapplies the current adapter state without changing it. The lab then
ends with `BluetoothBackendStoppedError`:

- `reason: 'adapter-lost'` when the adapter is gone, keeping the original
  transport or protocol error as the cause;
- `reason: 'fixture-page-closed'` when the fixture's own page was closed;
- `reason: 'model-outcome-unknown'` when registration, preconnection or
  disconnection stopped after it had already changed the model, keeping the
  original timeout or cancellation as the cause.

All three carry `remediation: 'new-test-fixture'`; see the
[terminal lab contract](api.md#terminal-lab-context). GattLab never repairs or
replays the model.

A registration that races document destruction may get no reply from
Chromium. Its error then arrives only at the **30-second command deadline**,
with `model-outcome-unknown`, `model-operation-aborted` and the original
`BluetoothTimeoutError`. The model is invalidated without claiming that the
adapter was lost. Direct users of the CDP factory can shorten this deadline
with `commandDeadlineMs`; the Playwright fixture always uses 30,000 ms,
independent of its assertion and prompt timeouts.

After the lab ends, old handles keep their identity and journal snapshots.
Active operations, queue calls and already obtained prompts reject with the
first recorded terminal error, and pending GattLab waits settle exactly once.
Cleanup stays idempotent; a closed fixture page can add a reportable
page-session cleanup failure. A new test fixture can then reuse the cleaned
browser process with an empty model. The old fixture cannot restart, adopt
another page or take over the new fixture's lease.

`navigator.bluetooth.getAvailability() === true` does **not** mean the virtual
adapter is still live: a new document can report `true` after the emulation was
lost. Chromium's source suggests that such a document could fall back to a
real host adapter, although this has not been demonstrated. Ending the lab
stops GattLab's own chooser handling and responses, but it does not intercept
the application's own Web Bluetooth calls or isolate the host adapter.

Started protocol commands have their own 30,000 ms deadline, separate from
`operationTimeoutMs` and `promptTimeoutMs`. Registration, preconnection and
the hierarchy rebuild share one deadline. After a deadline that did not touch
the model, GattLab runs at most one bounded health check; if the model may
have changed, the lab ends immediately. When an earlier state or liveness
command is still unanswered, a later check sends nothing and reports an
unconfirmed timeout with `centralStateBlocked: true` and remediation
`dispose-lab`; it does not assume the adapter was lost. The 30-second default
is far above how long these commands normally take; it only bounds a command
that Chromium never answers.

See the [deadline and error fields](api.md#independent-command-and-application-deadlines)
and [troubleshooting](troubleshooting.md#document-destruction-and-process-reuse).
A scripted GATT disconnection on a live adapter, followed by the hierarchy
rebuild, remains a separate supported journey.

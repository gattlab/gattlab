import {
  burstPayloads,
  descriptorWritePayload,
  firmwareCharacteristicUuid,
  ioCharacteristicUuid,
  ioDescriptorUuid,
  notificationCharacteristicUuid,
  serviceUuid,
  writePayload,
  withoutResponsePayload,
} from './bluetooth-profile.js';

function requiredElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null)
    throw new Error(`Missing application element: ${selector}`);
  return element;
}

const status = requiredElement('[data-testid="status"]');
const battery = requiredElement('[data-testid="battery"]');
const written = requiredElement('[data-testid="written"]');
const errorName = requiredElement('[data-testid="error-name"]');
const errorMessage = requiredElement('[data-testid="error-message"]');
const knownDevice = requiredElement('[data-testid="known-device"]');

let notificationCharacteristic: BluetoothRemoteGATTCharacteristic | undefined;
let regressionService: BluetoothRemoteGATTService | undefined;
let commandCharacteristic: BluetoothRemoteGATTCharacteristic | undefined;

function setStatus(value: string): void {
  status.textContent = value;
}

function clearError(): void {
  errorName.textContent = '--';
  errorMessage.textContent = '--';
}

function showError(operation: string, error: unknown): void {
  setStatus(`${operation}-error`);
  errorName.textContent = error instanceof Error ? error.name : 'UnknownError';
  errorMessage.textContent =
    error instanceof Error ? error.message : String(error);
}

// One shared listener: adding it again for the same device has no effect, so
// it always runs before a listener that the app adds later.
function showDisconnected(): void {
  regressionService = undefined;
  commandCharacteristic = undefined;
  setStatus('disconnected');
}

function trackDisconnection(device: BluetoothDevice): BluetoothDevice {
  device.addEventListener('gattserverdisconnected', showDisconnected);
  return device;
}

async function chooseDevice(): Promise<BluetoothDevice> {
  return trackDisconnection(
    await navigator.bluetooth.requestDevice({
      filters: [{ services: [serviceUuid] }],
    }),
  );
}

async function getService(
  device: BluetoothDevice,
): Promise<BluetoothRemoteGATTService> {
  if (device.gatt === undefined) {
    throw new DOMException(
      'The selected device has no GATT server.',
      'NotSupportedError',
    );
  }
  const server = await device.gatt.connect();
  return server.getPrimaryService(serviceUuid);
}

async function connectAndGetService(): Promise<BluetoothRemoteGATTService> {
  return getService(await chooseDevice());
}

async function readAndWrite(
  connect: () => Promise<BluetoothRemoteGATTService>,
): Promise<void> {
  clearError();
  setStatus('connecting');
  try {
    const service = await connect();
    const characteristic =
      await service.getCharacteristic(ioCharacteristicUuid);
    const value = await characteristic.readValue();
    battery.textContent = `${String(value.getUint8(0))}%`;
    await characteristic.writeValueWithResponse(new Uint8Array(writePayload));
    written.textContent = writePayload.join(',');
    setStatus('ready');
  } catch (error) {
    showError('operation', error);
  }
}

requiredElement('#connect').addEventListener('click', () => {
  void readAndWrite(connectAndGetService);
});

// On a later visit, reconnect to a device the user chose before, without the
// chooser: wait until it advertises, then connect. getDevices() and
// watchAdvertisements() are experimental; without them the app only offers
// the chooser.
async function reconnectToKnownDevice(): Promise<void> {
  if (typeof navigator.bluetooth.getDevices !== 'function') {
    knownDevice.textContent = 'unsupported';
    return;
  }
  const [device] = await navigator.bluetooth.getDevices();
  if (device === undefined) {
    knownDevice.textContent = 'none';
    return;
  }
  if (typeof device.watchAdvertisements !== 'function') {
    knownDevice.textContent = 'unsupported';
    return;
  }
  trackDisconnection(device);
  device.addEventListener(
    'advertisementreceived',
    (event) => {
      knownDevice.textContent = `in range (${String(event.rssi)} dBm)`;
      void readAndWrite(() => getService(device));
    },
    { once: true },
  );
  await device.watchAdvertisements();
  knownDevice.textContent = 'watching';
}

void reconnectToKnownDevice().catch((error: unknown) => {
  showError('known-device', error);
});

// Stay connected: when the device drops the connection, connect to it again.
// The delay doubles after every failed attempt. After the last attempt the app
// shows the error and waits for a click.
const reconnectDelaysMs = [1_000, 2_000, 4_000];
const reconnectAttempt = requiredElement('[data-testid="reconnect-attempt"]');
let reconnecting = false;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function reconnect(device: BluetoothDevice): Promise<void> {
  if (reconnecting) return;
  reconnecting = true;
  clearError();
  let lastError: unknown;
  try {
    for (const [index, milliseconds] of reconnectDelaysMs.entries()) {
      reconnectAttempt.textContent = `${String(index + 1)} of ${String(reconnectDelaysMs.length)}`;
      setStatus('waiting-to-reconnect');
      await delay(milliseconds);
      setStatus('reconnecting');
      try {
        await getService(device);
        setStatus('connected');
        return;
      } catch (error) {
        lastError = error;
      }
    }
    showError('reconnect', lastError);
  } finally {
    reconnecting = false;
  }
}

// Shared for the same reason as showDisconnected().
function reconnectAfterDrop(event: Event): void {
  void reconnect(event.target as BluetoothDevice);
}

requiredElement('#stay-connected').addEventListener('click', async () => {
  clearError();
  setStatus('connecting');
  try {
    const device = await chooseDevice();
    await getService(device);
    device.addEventListener('gattserverdisconnected', reconnectAfterDrop);
    setStatus('connected');
  } catch (error) {
    showError('connection', error);
  }
});

// Commands share one queue: a command starts only after the previous one was
// answered, however fast the user clicks. The other buttons do not use this
// queue. When a command fails, the app drops the ones waiting behind it, so
// only a click ever opens the chooser.
const commandOpcode = 0x43;
const maxCommand = 0xff;
const queuedCommands = requiredElement('[data-testid="commands-queued"]');
const sentCommands = requiredElement('[data-testid="commands-sent"]');
const waitingCommands: number[] = [];
const sent: number[] = [];
let nextCommand = 1;
let sendingCommands = false;

function showWaitingCommands(): void {
  queuedCommands.textContent = String(waitingCommands.length);
}

async function getCommandCharacteristic(): Promise<BluetoothRemoteGATTCharacteristic> {
  if (commandCharacteristic === undefined) {
    regressionService ??= await connectAndGetService();
    commandCharacteristic =
      await regressionService.getCharacteristic(ioCharacteristicUuid);
  }
  return commandCharacteristic;
}

async function sendCommands(first: number): Promise<void> {
  sendingCommands = true;
  clearError();
  setStatus('sending-command');
  try {
    const io = await getCommandCharacteristic();
    let command: number | undefined = first;
    while (command !== undefined) {
      await io.writeValueWithResponse(new Uint8Array([commandOpcode, command]));
      sent.push(command);
      sentCommands.textContent = sent.join(',');
      command = waitingCommands.shift();
      showWaitingCommands();
    }
    setStatus('command-sent');
  } catch (error) {
    waitingCommands.length = 0;
    showWaitingCommands();
    showError('command', error);
  } finally {
    sendingCommands = false;
  }
}

requiredElement('#send-command').addEventListener('click', () => {
  const command = nextCommand;
  nextCommand = command === maxCommand ? 1 : command + 1;
  if (sendingCommands) {
    waitingCommands.push(command);
    showWaitingCommands();
  } else {
    void sendCommands(command);
  }
});

requiredElement('#cancel').addEventListener('click', async () => {
  clearError();
  setStatus('choosing');
  try {
    await chooseDevice();
    setStatus('selected');
  } catch (error) {
    showError('chooser', error);
  }
});

requiredElement('#availability').addEventListener('click', async () => {
  clearError();
  setStatus('checking-availability');
  try {
    const available = await navigator.bluetooth.getAvailability();
    setStatus(available ? 'available' : 'unavailable');
  } catch (error) {
    showError('availability', error);
  }
});

requiredElement('#subscribe').addEventListener('click', async () => {
  clearError();
  setStatus('subscribing');
  try {
    const service = await connectAndGetService();
    notificationCharacteristic = await service.getCharacteristic(
      notificationCharacteristicUuid,
    );
    await notificationCharacteristic.startNotifications();
    setStatus('subscribed');
  } catch (error) {
    showError('subscription', error);
  }
});

requiredElement('#unsubscribe').addEventListener('click', async () => {
  clearError();
  setStatus('unsubscribing');
  try {
    if (notificationCharacteristic === undefined) {
      throw new DOMException(
        'Subscribe before unsubscribing.',
        'InvalidStateError',
      );
    }
    await notificationCharacteristic.stopNotifications();
    setStatus('unsubscribed');
  } catch (error) {
    showError('unsubscription', error);
  }
});

function registerAttributeAction(
  selector: string,
  pending: string,
  completed: string,
  operation: (service: BluetoothRemoteGATTService) => Promise<void>,
): void {
  requiredElement(selector).addEventListener('click', async () => {
    clearError();
    setStatus(pending);
    try {
      regressionService ??= await connectAndGetService();
      await operation(regressionService);
      setStatus(completed);
    } catch (error) {
      showError('operation', error);
    }
  });
}

registerAttributeAction(
  '#read-both',
  'reading-both',
  'both-read',
  async (service) => {
    const io = await service.getCharacteristic(ioCharacteristicUuid);
    const value = await io.readValue();
    requiredElement('[data-testid="regression-battery"]').textContent =
      `${String(value.getUint8(0))}%`;
    const firmware = await service.getCharacteristic(
      firmwareCharacteristicUuid,
    );
    const revision = await firmware.readValue();
    requiredElement('[data-testid="firmware"]').textContent =
      new TextDecoder().decode(revision);
  },
);

// The firmware revision stands for a value that the device refuses to send until
// it is paired. Which exception the app gets then depends on the platform, so
// the app doesn't check its name: it asks the user to check the pairing after
// every failure that leaves the connection open.
requiredElement('#read-protected').addEventListener('click', async () => {
  clearError();
  setStatus('reading-protected');
  try {
    regressionService ??= await connectAndGetService();
    const firmware = await regressionService.getCharacteristic(
      firmwareCharacteristicUuid,
    );
    const revision = await firmware.readValue();
    requiredElement('[data-testid="firmware"]').textContent =
      new TextDecoder().decode(revision);
    setStatus('protected-read');
  } catch (error) {
    showError('protected-read', error);
    if (regressionService?.device.gatt?.connected === true)
      setStatus('check-pairing');
  }
});

registerAttributeAction(
  '#read-descriptor',
  'reading-descriptor',
  'descriptor-read',
  async (service) => {
    const io = await service.getCharacteristic(ioCharacteristicUuid);
    const descriptor = await io.getDescriptor(ioDescriptorUuid);
    const value = await descriptor.readValue();
    requiredElement('[data-testid="descriptor-read"]').textContent = Array.from(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    ).join(',');
  },
);

registerAttributeAction(
  '#write-descriptor',
  'writing-descriptor',
  'descriptor-written',
  async (service) => {
    const io = await service.getCharacteristic(ioCharacteristicUuid);
    const descriptor = await io.getDescriptor(ioDescriptorUuid);
    await descriptor.writeValue(new Uint8Array(descriptorWritePayload));
    requiredElement('[data-testid="descriptor-written"]').textContent =
      descriptorWritePayload.join(',');
  },
);

registerAttributeAction(
  '#write-without-response',
  'writing-without-response',
  'without-response-written',
  async (service) => {
    const io = await service.getCharacteristic(ioCharacteristicUuid);
    await io.writeValueWithoutResponse(new Uint8Array(withoutResponsePayload));
    requiredElement('[data-testid="without-response-written"]').textContent =
      withoutResponsePayload.join(',');
  },
);

registerAttributeAction(
  '#write-burst',
  'writing-burst',
  'burst-written',
  async (service) => {
    const io = await service.getCharacteristic(ioCharacteristicUuid);
    const completed = requiredElement('[data-testid="burst-completed"]');
    completed.textContent = '0';
    for (const [index, payload] of burstPayloads.entries()) {
      await io.writeValueWithResponse(new Uint8Array(payload));
      completed.textContent = String(index + 1);
    }
  },
);

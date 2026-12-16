import type { Page } from '@playwright/test';

import type {
  BluetoothLab,
  DevicePrompt,
  PeripheralHandle,
} from '../src/index.js';
import { expect, publicTest as test } from './fixtures.js';

// "Choose" calls requestDevice() with the options that the test sets. After a
// choice, findService() connects and looks for one service.
const application = `<!doctype html>
<button type="button">Choose</button>
<output data-testid="status">idle</output>
<script>
  let device;
  document.querySelector('button').onclick = async () => {
    const status = document.querySelector('output');
    status.textContent = 'choosing';
    try {
      device = await navigator.bluetooth.requestDevice(window.requestOptions);
      status.textContent = 'chose ' + String(device.name);
    } catch (error) {
      status.textContent = error.name;
    }
  };
  window.findService = async (uuid) => {
    const server = await device.gatt.connect();
    return server.getPrimaryService(uuid).then(
      () => 'found',
      (error) => error.name,
    );
  };
</script>`;

interface DataFilter {
  readonly companyIdentifier: number;
  readonly dataPrefix?: Uint8Array;
  readonly mask?: Uint8Array;
}

interface Filter {
  readonly name?: string;
  readonly namePrefix?: string;
  readonly services?: readonly string[];
  readonly manufacturerData?: readonly DataFilter[];
}

interface RequestOptions {
  readonly filters?: readonly Filter[];
  readonly exclusionFilters?: readonly Filter[];
  readonly acceptAllDevices?: boolean;
  readonly optionalServices?: readonly string[];
}

const company = 0x0477;
const otherCompany = 0x0118;

const definitions = {
  'Thermo 1': {
    address: '70:80:00:00:00:11',
    name: 'Thermo 1',
    manufacturerData: [{ companyId: company, data: [0x01, 0x10, 0x20] }],
    services: [{ uuid: '180f' }, { uuid: '180a' }],
    advertisement: { rssi: -40, name: 'Thermo 1' },
  },
  'Thermo 2': {
    address: '70:80:00:00:00:12',
    name: 'Thermo 2',
    manufacturerData: [{ companyId: company, data: [0x02, 0x1f] }],
    services: [{ uuid: '180f' }],
  },
  Lamp: {
    address: '70:80:00:00:00:13',
    name: 'Lamp',
    manufacturerData: [{ companyId: otherCompany, data: [0x01] }],
    services: [{ uuid: '180d' }],
    advertisement: {
      rssi: -40,
      serviceUuids: ['180f'],
      manufacturerData: [{ companyId: company, data: [0x01] }],
    },
  },
} as const;

type DeviceName = keyof typeof definitions;

async function openApplication(
  page: Page,
  url: string,
  bluetooth: BluetoothLab,
) {
  await page.route(url, (route) =>
    route.fulfill({ contentType: 'text/html', body: application }),
  );
  await page.goto(url);
  return {
    thermo: await bluetooth.createPeripheral(definitions['Thermo 1']),
    otherThermo: await bluetooth.createPeripheral(definitions['Thermo 2']),
    lamp: await bluetooth.createPeripheral(definitions.Lamp),
  };
}

async function openChooser(
  page: Page,
  bluetooth: BluetoothLab,
  options: RequestOptions,
): Promise<DevicePrompt> {
  await page.evaluate((value) => {
    Object.assign(globalThis, { requestOptions: value });
  }, options);
  const prompted = bluetooth.waitForDevicePrompt();
  await page.getByRole('button', { name: 'Choose' }).click();
  return prompted;
}

// The first list can be incomplete, so wait until it has the peripheral.
async function choose(
  page: Page,
  prompt: DevicePrompt,
  peripheral: PeripheralHandle,
  name = 'Thermo 1',
): Promise<void> {
  await expect
    .poll(() => prompt.devices.map(({ id }) => id))
    .toContain(peripheral.address);
  await prompt.select(peripheral);
  await expect(page.getByTestId('status')).toHaveText(`chose ${name}`);
}

// Chromium reports every match before it answers the cancellation, so the list
// is complete afterwards. Its order isn't stable.
async function cancelAndList(
  page: Page,
  prompt: DevicePrompt,
): Promise<string[]> {
  await prompt.cancel();
  await expect(page.getByTestId('status')).toHaveText('NotFoundError');
  return prompt.devices
    .map(
      ({ id }) =>
        Object.values(definitions).find(({ address }) => address === id)
          ?.name ?? id,
    )
    .sort();
}

function findService(page: Page, uuid: string): Promise<string> {
  return page.evaluate(
    (value) =>
      (
        globalThis as unknown as {
          findService(uuid: string): Promise<string>;
        }
      ).findService(value),
    uuid,
  );
}

const data = (filter: Omit<DataFilter, 'companyIdentifier'> = {}) => ({
  manufacturerData: [{ companyIdentifier: company, ...filter }],
});

const cases: readonly [string, RequestOptions, readonly DeviceName[]][] = [
  ['name matches', { filters: [{ name: 'Thermo 1' }] }, ['Thermo 1']],
  ['name needs the whole name', { filters: [{ name: 'Thermo' }] }, []],
  [
    'namePrefix matches the start of the name',
    { filters: [{ namePrefix: 'Thermo' }] },
    ['Thermo 1', 'Thermo 2'],
  ],
  ['namePrefix is case-sensitive', { filters: [{ namePrefix: 'thermo' }] }, []],
  [
    'companyIdentifier matches any data of the company',
    { filters: [data()] },
    ['Thermo 1', 'Thermo 2'],
  ],
  [
    'dataPrefix matches the first bytes',
    { filters: [data({ dataPrefix: new Uint8Array([0x01]) })] },
    ['Thermo 1'],
  ],
  [
    'dataPrefix without a mask compares every bit',
    { filters: [data({ dataPrefix: new Uint8Array([0x00, 0x0f]) })] },
    [],
  ],
  [
    'mask limits dataPrefix to the selected bits',
    {
      filters: [
        data({
          dataPrefix: new Uint8Array([0x00, 0x0f]),
          mask: new Uint8Array([0x00, 0x0f]),
        }),
      ],
    },
    ['Thermo 2'],
  ],
  [
    'a filter needs all of its fields to match',
    { filters: [{ namePrefix: 'Thermo', services: ['device_information'] }] },
    ['Thermo 1'],
  ],
  [
    'a device needs only one of the filters to match',
    { filters: [{ services: ['heart_rate'] }, { name: 'Thermo 2' }] },
    ['Lamp', 'Thermo 2'],
  ],
  [
    'exclusionFilters remove a device by name',
    {
      filters: [{ services: ['battery_service'] }],
      exclusionFilters: [{ name: 'Thermo 2' }],
    },
    ['Thermo 1'],
  ],
  [
    'exclusionFilters remove a device by manufacturer data',
    {
      filters: [{ namePrefix: 'Thermo' }],
      exclusionFilters: [data({ dataPrefix: new Uint8Array([0x01]) })],
    },
    ['Thermo 2'],
  ],
  [
    'acceptAllDevices lists every device',
    { acceptAllDevices: true },
    ['Lamp', 'Thermo 1', 'Thermo 2'],
  ],
];

for (const [title, options, expected] of cases) {
  test(`chooser filters: ${title}`, async ({
    page,
    applicationUrl,
    bluetooth,
  }) => {
    await openApplication(page, applicationUrl, bluetooth);
    const prompt = await openChooser(page, bluetooth, options);
    expect(await cancelAndList(page, prompt)).toEqual(expected);
  });
}

test('a service outside the request options fails with SecurityError', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { thermo } = await openApplication(page, applicationUrl, bluetooth);

  // Without any allowed service, the lookup doesn't even start discovery.
  await choose(
    page,
    await openChooser(page, bluetooth, { acceptAllDevices: true }),
    thermo,
  );
  expect(await findService(page, 'battery_service')).toBe('SecurityError');
  await expect
    .poll(() => thermo.operations().map(({ request }) => request.type))
    .toEqual(['connection']);
});

test('a service in a filter gives access to that service only', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { thermo } = await openApplication(page, applicationUrl, bluetooth);
  await choose(
    page,
    await openChooser(page, bluetooth, {
      filters: [{ services: ['battery_service'] }],
    }),
    thermo,
  );
  expect(await findService(page, 'battery_service')).toBe('found');
  expect(await findService(page, 'device_information')).toBe('SecurityError');
});

test('optionalServices gives access to a service without filtering by it', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { thermo } = await openApplication(page, applicationUrl, bluetooth);
  await choose(
    page,
    await openChooser(page, bluetooth, {
      acceptAllDevices: true,
      optionalServices: ['battery_service', 'heart_rate'],
    }),
    thermo,
  );
  expect(await findService(page, 'battery_service')).toBe('found');
  // The application may use this service, but the device doesn't have it.
  expect(await findService(page, 'heart_rate')).toBe('NotFoundError');
});

test('advertise() changes the filtered data only while a chooser is open', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { lamp } = await openApplication(page, applicationUrl, bluetooth);
  const byCompany = { filters: [data()] };

  await lamp.advertise();
  const closed = await openChooser(page, bluetooth, byCompany);
  expect(await cancelAndList(page, closed)).toEqual(['Thermo 1', 'Thermo 2']);

  const open = await openChooser(page, bluetooth, byCompany);
  await lamp.advertise();
  expect(await cancelAndList(page, open)).toEqual([
    'Lamp',
    'Thermo 1',
    'Thermo 2',
  ]);

  // The advertised manufacturer data replaces the data of the definition.
  const replaced = await openChooser(page, bluetooth, {
    filters: [{ manufacturerData: [{ companyIdentifier: otherCompany }] }],
  });
  expect(await cancelAndList(page, replaced)).toEqual([]);

  // The advertised services are added to the services of the definition.
  const merged = await openChooser(page, bluetooth, {
    filters: [{ services: ['heart_rate', 'battery_service'] }],
  });
  expect(await cancelAndList(page, merged)).toEqual(['Lamp']);
});

test('advertise() removes the name that the filters and the application see', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { thermo } = await openApplication(page, applicationUrl, bluetooth);
  const byName = { filters: [{ name: 'Thermo 1' }] };

  const named = await openChooser(page, bluetooth, byName);
  await thermo.advertise();
  expect(await cancelAndList(page, named)).toEqual(['Thermo 1']);

  const nameless = await openChooser(page, bluetooth, byName);
  expect(await cancelAndList(page, nameless)).toEqual([]);

  const byService = await openChooser(page, bluetooth, {
    filters: [{ services: ['device_information'] }],
  });
  await choose(page, byService, thermo, 'null');
});

test('a dropped device returns to a chooser that filters by service, not by name', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  const { thermo } = await openApplication(page, applicationUrl, bluetooth);
  await choose(
    page,
    await openChooser(page, bluetooth, {
      filters: [{ services: ['device_information'] }],
    }),
    thermo,
  );
  expect(await findService(page, 'device_information')).toBe('found');
  await thermo.disconnect();

  const byName = await openChooser(page, bluetooth, {
    filters: [{ name: 'Thermo 1' }],
  });
  await thermo.advertise();
  expect(await cancelAndList(page, byName)).toEqual([]);

  const byService = await openChooser(page, bluetooth, {
    filters: [{ services: ['device_information'] }],
  });
  await thermo.advertise();
  expect(await cancelAndList(page, byService)).toEqual(['Thermo 1']);
});

test('a peripheral without services needs a preconnection to be listed', async ({
  page,
  applicationUrl,
  bluetooth,
}) => {
  await openApplication(page, applicationUrl, bluetooth);
  await bluetooth.createPeripheral({
    address: '70:80:00:00:00:14',
    name: 'Tag',
  });
  const preconnected = await bluetooth.createPreconnectedPeripheral({
    address: '70:80:00:00:00:15',
    name: 'Tag',
  });

  const prompt = await openChooser(page, bluetooth, {
    filters: [{ name: 'Tag' }],
  });
  expect(await cancelAndList(page, prompt)).toEqual([preconnected.address]);
});

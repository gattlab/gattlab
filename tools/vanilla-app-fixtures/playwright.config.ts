import process from 'node:process';

import { defineConfig } from '@playwright/test';
import type { GattLabFixtureOptions } from '@gattlab/playwright';

const webBluetoothArgs =
  process.platform === 'linux' ? ['--enable-features=WebBluetooth'] : [];
// getDevices() and watchAdvertisements() need this switch, which turns on every
// experimental web platform feature; only the known-device spec uses it.
const knownDeviceSpec = 'vanilla-known-device.spec.ts';

const use = {
  browserName: 'chromium',
  headless: true,
  gattlab: {
    artifacts: 'retain-on-failure',
    operationTimeoutMs: 5_000,
    promptTimeoutMs: 5_000,
    teardownTimeoutMs: 5_000,
  },
} as const;

export default defineConfig<{ gattlab: GattLabFixtureOptions }>({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  forbidOnly: true,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  outputDir: './test-results',
  projects: [
    {
      name: 'chromium',
      testIgnore: `**/${knownDeviceSpec}`,
      use: { ...use, launchOptions: { args: webBluetoothArgs } },
    },
    {
      name: 'known-device',
      testMatch: `**/${knownDeviceSpec}`,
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
  ],
});

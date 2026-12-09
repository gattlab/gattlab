import { bytes, expect, test } from '@gattlab/playwright';

import { writePayload } from '../app/dist/bluetooth-profile.js';
import {
  createProbePeripheral,
  startApplication,
  stopApplication,
} from './probe-support.js';

// Runs only in the `known-device` project, which launches Chromium with
// --enable-experimental-web-platform-features (see playwright.config.ts).

let application: Awaited<ReturnType<typeof startApplication>>;

test.beforeAll(async () => {
  application = await startApplication();
});

test.afterAll(async () => {
  if (application !== undefined) await stopApplication(application);
});

test('14: reconnects to a known device without the chooser', async ({
  bluetooth,
  context,
  page,
}) => {
  await page.goto(application.url);
  // The app looks for a known device on load. Awaiting the result keeps that
  // lookup from finding the device chosen below.
  await expect(page.getByTestId('known-device')).toHaveText('none');
  const { peripheral, io } = await createProbePeripheral(bluetooth);
  io.reads.queue(bytes([87]));
  io.reads.queue(bytes([42]));

  // First visit: the user chooses the device once.
  const firstWrite = io.waitForWrite();
  const promptPromise = bluetooth.waitForDevicePrompt();
  await page.getByRole('button', { name: 'Connect, read, and write' }).click();
  await (await promptPromise).select(peripheral);
  await expect(page.getByTestId('status')).toHaveText('ready');
  await expect(page.getByTestId('battery')).toHaveText('87%');
  await firstWrite;
  await peripheral.disconnect();
  await expect(page.getByTestId('status')).toHaveText('disconnected');

  // Next visit: the permission belongs to the BrowserContext, so a second page
  // of the same context stands in for it. Reloading the first page would
  // destroy the emulated adapter. The page stays open until the context
  // closes, after the lab has been disposed.
  const nextVisit = await context.newPage();
  await nextVisit.goto(application.url);
  await expect(nextVisit.getByTestId('known-device')).toHaveText('watching');
  expect(
    peripheral
      .operations()
      .filter(({ request }) => request.type === 'connection'),
  ).toHaveLength(1);

  // The app connects only after the advertisement, so arm the write waiter
  // right before it.
  const secondWrite = io.waitForWrite();
  await peripheral.advertise();
  await expect(nextVisit.getByTestId('known-device')).toHaveText(
    'in range (-42 dBm)',
  );
  await expect(nextVisit.getByTestId('status')).toHaveText('ready');
  await expect(nextVisit.getByTestId('battery')).toHaveText('42%');
  await expect(secondWrite).resolves.toEqual({
    data: bytes(writePayload),
    writeType: 'with-response',
  });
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

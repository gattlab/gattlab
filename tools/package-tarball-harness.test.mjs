import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  isInside,
  listedFiles,
  pnpmInvocation,
} from './package-tarball-harness.mjs';

test('isInside rejects a candidate on another Windows drive', () => {
  const { win32 } = path;
  assert.equal(
    isInside('D:\\repo', 'D:\\repo\\node_modules\\@gattlab\\core', win32),
    true,
  );
  assert.equal(isInside('D:\\repo', 'D:\\repo', win32), false);
  assert.equal(isInside('D:\\repo', 'D:\\other', win32), false);
  // relative() returns the candidate's absolute path across drives.
  assert.equal(
    isInside('D:\\repo', 'C:\\Temp\\consumer\\node_modules', win32),
    false,
  );
  assert.equal(
    isInside('/repo', '/repo/node_modules/@gattlab/core', path.posix),
    true,
  );
  assert.equal(isInside('/repo', '/tmp/consumer', path.posix), false);
});

test('listedFiles resolves compiler paths for comparison on Windows', () => {
  const output = 'D:/probe/consumer/tests/app.spec.ts\r\n\r\nD:/lib.d.ts\n';
  assert.deepEqual(listedFiles(output, path.win32), [
    'D:\\probe\\consumer\\tests\\app.spec.ts',
    'D:\\lib.d.ts',
  ]);
  assert.deepEqual(listedFiles('/probe/tests/app.spec.ts\n', path.posix), [
    '/probe/tests/app.spec.ts',
  ]);
});

test('pnpmInvocation starts the running pnpm only on Windows', () => {
  const args = ['exec', 'playwright', 'test'];
  const executable = 'C:\\pnpm\\pnpm.exe';
  assert.deepEqual(
    pnpmInvocation(args, {
      platform: 'linux',
      environment: { npm_execpath: '/usr/lib/pnpm/bin/pnpm.cjs' },
    }),
    { command: 'pnpm', args },
  );
  assert.deepEqual(
    pnpmInvocation(args, {
      platform: 'win32',
      environment: { npm_execpath: executable },
    }),
    { command: executable, args },
  );
  assert.deepEqual(
    pnpmInvocation(args, {
      platform: 'win32',
      environment: { npm_execpath: 'C:\\corepack\\pnpm\\bin\\pnpm.cjs' },
      nodeExecutable: 'C:\\node\\node.exe',
    }),
    {
      command: 'C:\\node\\node.exe',
      args: ['C:\\corepack\\pnpm\\bin\\pnpm.cjs', ...args],
    },
  );
  // Another package manager's script, or no script at all, keeps `pnpm`.
  for (const environment of [
    { npm_execpath: 'C:\\npm\\bin\\npm-cli.js' },
    {},
  ]) {
    assert.deepEqual(pnpmInvocation(args, { platform: 'win32', environment }), {
      command: 'pnpm',
      args,
    });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { promiseWithResolvers } from '../src/promise-utils.mjs';

test('promiseWithResolvers resolves and rejects', async () => {
  const { promise, resolve, reject } = promiseWithResolvers();
  resolve(42);
  assert.equal(await promise, 42);
  const failed = promiseWithResolvers();
  failed.reject(Error('nope'));
  await assert.rejects(failed.promise, /nope/);
});
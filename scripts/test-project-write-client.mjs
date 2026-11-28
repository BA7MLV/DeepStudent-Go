import assert from 'node:assert/strict';
import test from 'node:test';
import { serverClient } from '../apps/web/src/api/serverClient.ts';
import { accountLifecycle } from '../apps/web/src/client/account-lifecycle.ts';
import { pinDataGeneration } from '../apps/web/src/client/data-generation.ts';

test('project REST writes use the editor lifetime and never learn authority from reads', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, method: init.method ?? 'GET', epoch: new Headers(init.headers).get('x-wangke-data-epoch'), signal: init.signal });
    return Response.json({ id: 'project', epoch: 'observed-generation' });
  });
  t.after(() => accountLifecycle.invalidate());

  const opened = accountLifecycle.acquire('owner');
  await serverClient.project('project');
  await assert.rejects(serverClient.updateProject('project', { name: 'Editor draft' }, opened), /records_generation_changed/);
  assert.equal(requests.length, 1, 'reading a project did not authorize a write');

  pinDataGeneration(opened, 'login-generation');
  await serverClient.project('project');
  await serverClient.createProject('Name', 'agent', opened);
  await serverClient.updateProject('project', { name: 'Editor draft' }, opened);
  await serverClient.grantProject('project', 'agent', 'read', opened);
  assert.deepEqual(requests.map(({ method, epoch }) => [method, epoch]), [
    ['GET', null], ['GET', null], ['POST', 'login-generation'], ['PATCH', 'login-generation'], ['PUT', 'login-generation'],
  ]);
  assert.ok(requests.slice(2).every(({ signal }) => signal === opened.signal));

  accountLifecycle.invalidate();
  pinDataGeneration(accountLifecycle.acquire('owner'), 'new-login-generation');
  await assert.rejects(serverClient.updateProject('project', { name: 'Old editor draft' }, opened), /client_account_changed/);
  assert.equal(requests.length, 5, 'reauthentication did not rearm an old editor');
});

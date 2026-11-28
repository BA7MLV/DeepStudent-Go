import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { mock } from 'node:test';
import { fixtureDomain } from './fixture-domain.mjs';
import { eventually, withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

const endpoint = (id, route, filename) => `/projects/${id}/${route}?${new URLSearchParams({ path: filename })}`;
const bytes = Buffer.from('a project upload with an admitted content digest');
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const conflict = { error: 'records_generation_changed' };

await withNativeExecutorFixture('project-write-generation', async ({ app, base, store, epoch: oldEpoch, headers: old, cookie, filesDir, password, owner }) => {
  const inject = (method, url, headers, payload) => app.inject({ method, url: `/api/v1${url}`, headers, payload });
  const call = async (method, url, payload, status = 200, headers = old) => {
    const result = await inject(method, url, headers, payload);
    assert.equal(result.statusCode, status, `${method} ${url}: ${result.body}`);
    return result;
  };
  const json = async (...args) => (await call(...args)).json();
  const rotate = () => store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(crypto.randomUUID());
  const login = async () => {
    const result = await call('POST', '/auth/password/login', { password }, 200, {});
    const epoch = result.json().epoch;
    assert.ok(epoch && epoch !== oldEpoch);
    return { cookie: result.headers['set-cookie'].split(';')[0], 'x-wangke-data-epoch': epoch };
  };
  const workspace = path.join(filesDir, 'projects');
  const staging = path.join(filesDir, '.project-uploads');
  const tree = root => fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const filename = path.join(entry.parentPath, entry.name);
    return [path.relative(root, filename), entry.isFile() ? fs.readFileSync(filename) : null];
  }).sort(([a], [b]) => a.localeCompare(b)) : [];
  const snapshot = () => ({
    rows: Object.fromEntries(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .filter(({ name }) => !['sessions', 'api_tokens'].includes(name))
      .map(({ name }) => [name, store.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()])),
    files: tree(workspace),
  });

  const { agents: [agent] } = await json('GET', '/agents');
  const project = await json('POST', '/projects', { name: 'Original project', agentId: agent.id }, 201);
  const { id } = project;
  const projectPath = filename => path.join(workspace, id, filename);
  const restore = await json('POST', '/resources/folders', { name: 'Restore fixture' }, 201);
  const purge = await json('POST', '/resources/folders', { name: 'Delete fixture' }, 201);
  const trash = await json('POST', '/resources/folders', { name: 'Trash fixture' }, 201);
  await call('POST', `/resources/folders/${restore.id}/trash`);
  await call('PUT', endpoint(purge.id, 'text', 'purge.txt'), { text: 'delete only in control', expectedRevision: null });
  await call('POST', `/resources/folders/${purge.id}/trash`);
  const writeFile = (name, text) => json('PUT', endpoint(id, 'text', name), { text, expectedRevision: null });
  const remove = await writeFile('remove.txt', 'direct file');
  const moved = await writeFile('move.txt', 'resource move');
  const deleted = await writeFile('delete.txt', 'resource removal');
  const original = '# Original course';
  await writeFile('course.md', original);
  const directory = await json('GET', `/resources?projectId=${id}`);
  const course = directory.entries.find(entry => entry.name === 'course.md');
  assert.ok(course?.courseId);

  const upload = async (headers, filename) => {
    const operationId = crypto.randomUUID();
    const result = await fixtureDomain(app, headers.cookie, { user: { id: owner }, epoch: headers['x-wangke-data-epoch'] }, 'resourceCommand', {
      operationId, epoch: headers['x-wangke-data-epoch'], operation: { kind: 'upload', projectId: id, path: filename, size: bytes.length, sha256, contentType: 'text/plain' },
    });
    assert.deepEqual(result, { ok: true, value: { operationId, upload: true } });
    return { operationId, url: `/projects/${id}/uploads?operationId=${operationId}` };
  };
  const binary = { 'content-type': 'application/octet-stream' };
  const stale = await upload(old, 'stale.txt');
  const fixtures = [
    ['POST', '/projects', { name: 'New project', agentId: agent.id }, 201, body => assert.equal(body.name, 'New project')],
    ['PATCH', `/projects/${id}`, { instructions: 'New instructions' }, 200, body => assert.equal(body.instructions, 'New instructions')],
    ['PUT', `/projects/${id}/agents/${agent.id}`, { role: 'read' }, 200, body => assert.equal(body.grants[0].role, 'read')],
    ['PUT', endpoint(id, 'text', 'new.txt'), { text: 'current input', expectedRevision: null }, 200, () => assert.equal(fs.readFileSync(projectPath('new.txt'), 'utf8'), 'current input')],
    ['POST', endpoint(id, 'directories', 'new-dir'), undefined, 201, () => assert.ok(fs.statSync(projectPath('new-dir')).isDirectory())],
    ['DELETE', `${endpoint(id, 'files', 'remove.txt')}&revision=${encodeURIComponent(remove.revision)}`, undefined, 200, () => assert.ok(!fs.existsSync(projectPath('remove.txt')))],
    ['POST', '/resources/folders', { name: 'New folder' }, 201, body => assert.equal(typeof body.folderId, 'number')],
    ['PATCH', '/resources/folders/color', { projectId: id, path: '', color: 'purple' }, 200, body => assert.equal(body.color, 'purple')],
    ['POST', '/resources/move', { projectId: id, targetProjectId: id, path: 'move.txt', target: 'moved.txt', revision: moved.revision }, 200, () => assert.equal(fs.readFileSync(projectPath('moved.txt'), 'utf8'), 'resource move')],
    ['DELETE', `/resources/file?${new URLSearchParams({ projectId: id, path: 'delete.txt', revision: deleted.revision })}`, undefined, 200, () => assert.ok(!fs.existsSync(projectPath('delete.txt')))],
    ['POST', `/resources/courses/${course.courseId}/text`, { text: '# Edited course', expected: original }, 200, () => assert.equal(fs.readFileSync(projectPath('course.md'), 'utf8'), '# Edited course')],
    ['POST', `/resources/folders/${trash.id}/trash`, undefined, 200, () => assert.ok(store.db.prepare('SELECT 1 FROM resource_trash WHERE project_id=?').get(trash.id))],
    ['POST', `/resources/folders/${restore.id}/restore`, undefined, 200, () => assert.ok(!store.db.prepare('SELECT 1 FROM resource_trash WHERE project_id=?').get(restore.id))],
    ['POST', `/resources/folders/${purge.id}/delete`, undefined, 200, () => assert.ok(!fs.existsSync(path.join(workspace, purge.id)))],
  ];

  rotate();
  const baseline = snapshot();
  for (const headers of [{ cookie }, old]) {
    for (const [method, url, payload] of fixtures) {
      assert.deepEqual(await json(method, url, payload, 409, headers), conflict);
      assert.deepEqual(snapshot(), baseline, `${method} ${url}: rejected write changed SQLite or project files`);
    }
    assert.deepEqual(await json('POST', stale.url, bytes, 409, { ...headers, ...binary }), conflict);
    assert.deepEqual(snapshot(), baseline);
    assert.ok(!fs.existsSync(staging), 'preflight rejection did not stage bytes');
    assert.equal((await json('GET', `/projects/${id}`, undefined, 200, headers)).name, 'Original project');
    assert.equal((await json('GET', endpoint(id, 'text', 'course.md'), undefined, 200, headers)).text, original);
    assert.equal((await call('GET', `/resources/courses/${course.courseId}`, undefined, 200, headers)).body, original);
    await call('HEAD', `/resources/courses/${course.courseId}`, undefined, 200, headers);
    assert.deepEqual(snapshot(), baseline, 'read routes neither required an epoch nor gave a subsequent write permission');
    assert.deepEqual(await json('PATCH', `/projects/${id}`, { name: 'Still stale' }, 409, headers), conflict);
  }

  const current = await login();
  for (const [method, url, payload, status, verify] of fixtures) {
    const before = snapshot();
    verify(await json(method, url, payload, status, current));
    assert.notDeepEqual(snapshot(), before, `${method} ${url}: current write did not persist`);
  }
  assert.deepEqual(await json('POST', stale.url, bytes, 409, { ...current, ...binary }), conflict, 'new login cannot rebind the old upload command');
  const unadmitted = await json('POST', `/projects/${id}/uploads`, bytes, 400, { ...current, ...binary });
  assert.deepEqual(unadmitted, { error: 'resource_upload_admission_required' });
  const good = await upload(current, 'valid.txt');
  const result = await json('POST', good.url, bytes, 201, { ...current, ...binary });
  assert.deepEqual(result, { kind: 'resourceUpload', projectId: id, path: 'valid.txt', size: bytes.length, sha256 });
  assert.deepEqual(fs.readFileSync(projectPath('valid.txt')), bytes);
  assert.deepEqual(await json('POST', good.url, bytes, 200, { ...current, ...binary }), result, 'receipt replay remains idempotent');

  const inFlight = await upload(current, 'interrupted.txt');
  const request = http.request(`${base}/api/v1${inFlight.url}`, {
    method: 'POST', headers: { ...current, ...binary, 'content-length': bytes.length },
  });
  const response = new Promise((resolve, reject) => {
    request.once('error', reject);
    request.once('response', async reply => {
      try {
        const chunks = [];
        for await (const chunk of reply) chunks.push(chunk);
        resolve({ status: reply.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) { reject(error); }
    });
  });
  try {
    request.write(bytes.subarray(0, 10));
    await eventually(() => {
      const receipt = store.db.prepare('SELECT result FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, inFlight.operationId);
      return JSON.parse(receipt.result).phase === 'receiving' && tree(staging).some(([_, content]) => content?.length === 10);
    });
    rotate();
    const rotated = snapshot();
    request.end(bytes.subarray(10));
    assert.deepEqual(await response, { status: 409, body: conflict });
    assert.deepEqual(snapshot(), rotated, 'old stream must not publish files, receipts, audits or change its receive lease after rotation');
    assert.deepEqual(tree(staging), [], 'private staging bytes never survive the rejected stream');
  } finally { request.destroy(); }

  // Pause the real upload after streaming but before its async MIME check
  // finishes. This exercises the publication fence, not just the stream check.
  const next = await login();
  const validating = await upload(next, 'late.txt');
  const originalOpen = fsPromises.open;
  let entered = false, release;
  const resume = new Promise(resolve => { release = resolve; });
  const open = mock.method(fsPromises, 'open', async (filename, ...args) => {
    if (typeof filename === 'string' && path.basename(path.dirname(filename)) === '.project-uploads') { entered = true; await resume; }
    return originalOpen(filename, ...args);
  });
  const pending = Promise.resolve(inject('POST', validating.url, { ...next, ...binary }, bytes));
  try {
    await Promise.race([
      eventually(() => entered),
      pending.then(reply => { throw new Error(`upload finished before its publication checkpoint: ${reply.statusCode} ${reply.body}`); }),
    ]);
    rotate();
    const rotated = snapshot();
    release();
    const reply = await pending;
    assert.equal(reply.statusCode, 409, reply.body);
    assert.deepEqual(reply.json(), conflict);
    assert.deepEqual(snapshot(), rotated, 'epoch rotation during MIME validation must prevent journal and file publication');
    assert.deepEqual(tree(staging), []);
  } finally {
    release();
    await pending;
    open.mock.restore();
  }
  console.log(`PASS: ${fixtures.length} project/resource REST writes reject missing/stale epochs without effects; current writes persist; uploads cannot publish after rotation during streaming or validation`);
});

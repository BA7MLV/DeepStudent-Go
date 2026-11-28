/** 会话级能力开关：关闭课程引用/联网搜索时，服务端不提供对应工具并拒绝越权调用。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseStore } from '../apps/api/src/storage/database.ts';
import { CloudRecords } from '../apps/api/src/cloud/records.ts';
import { CloudConfiguration } from '../apps/api/src/cloud/config.ts';
import { CloudTaskRunner, taskDto } from '../apps/api/src/cloud/tasks.ts';

const temporaryRoot = os.tmpdir();
fs.mkdirSync(temporaryRoot, { recursive: true });
const directory = fs.mkdtempSync(path.join(temporaryRoot, 'chat-toggles-'));
const store = new DatabaseStore(path.join(directory, 'db.sqlite'));
const records = new CloudRecords(store), configuration = new CloudConfiguration(store, directory);
const owner = crypto.randomUUID(), timestamp = new Date().toISOString();
store.db.prepare('INSERT INTO users(id,name,created_at) VALUES(?,?,?)').run(owner, owner, timestamp);
configuration.save(owner, {
  ...configuration.get(owner),
  providers: [{ id: 'p0', name: 'openai-chat', protocol: 'openai-chat', apiKey: 'test-only', baseUrl: 'https://p0.invalid/v1', serves: ['chat'], catalogId: '' }],
  llmModel: { providerId: 'p0', model: 'fixture' },
});
const put = (table, key, after) => records.apply(owner, [{ id: crypto.randomUUID(), table, key, before: records.get(owner, table, key), after }]);
const session = (id, overrides = {}) => put('chatSessions', id, { id, videoId: '__library_assistant__', title: '开关测试', createdAt: Date.now(), ...overrides });
put('videos', 'course-1', { id: 'course-1', name: '线性代数', createdAt: Date.now() });
const get = id => taskDto(store.db.prepare('SELECT * FROM cloud_tasks WHERE id=?').get(id));
const until = async predicate => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('toggle_fixture_timeout');
};
const enqueue = (sessionId, input = {}) => {
  const id = crypto.randomUUID();
  store.db.prepare('INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, owner, id, 'chat', `session:${sessionId}`, JSON.stringify({ sessionId, text: '这门课讲了什么？', ...input }), 'queued', timestamp, timestamp);
  return id;
};
const complete = async id => {
  await until(() => ['completed', 'failed'].includes(get(id).status));
  assert.equal(get(id).status, 'completed', JSON.stringify(get(id).error));
  assert.equal(script.length, 0);
  return get(id);
};
let script = [];
const seenTools = [];
const mockFetch = async (url, init) => {
  assert.match(String(url), /^https:\/\/p0\.invalid/);
  const next = script.shift();
  assert.ok(next, 'unexpected extra model request');
  const body = JSON.parse(init.body);
  seenTools.push(body.tools?.map(tool => tool.function.name) ?? []);
  const value = await next(body, init);
  const { text = '', calls = [], finish = calls.length ? 'tool_calls' : 'stop' } = value;
  return Response.json({ choices: [{ message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) }, finish_reason: finish }] });
};
const webCalls = [];
const webSearch = {
  definitions: () => ['websearch', 'webfetch'].map(name => ({ type: 'function', function: { name, description: 'Use the public web.', parameters: { type: 'object', properties: {} } } })),
  call: async (_owner, name) => { webCalls.push(name); return { kind: 'web_search', query: 'q', provider: 'stub', sources: [], durationMs: 1 }; },
};
const runner = new CloudTaskRunner(store, { records, configuration, filesDir: directory, fetch: mockFetch, webSearch });
const call = (id, name, args) => ({ id, name, args });

try {
  runner.start('http://127.0.0.1:1');

  const courseTools = ['list_courses', 'search_course_library', 'get_course_details'];
  const webTools = ['websearch', 'webfetch'];
  const assertTools = (tools, course, web) => {
    for (const name of courseTools) assert.equal(tools.includes(name), course, name);
    for (const name of webTools) assert.equal(tools.includes(name), web, name);
    assert.ok(tools.includes('read'), '通用工具仍可用');
  };
  const answer = async (id, course, web) => {
    script = [() => ({ text: '回答。' })];
    await complete(enqueue(id));
    assertTools(seenTools.at(-1), course, web);
  };

  // 未设置开关，即使已选择课程，模型也不能访问课程库或联网。
  session(1, { contextCourseIds: ['course-1'] });
  script = [() => ({ calls: [call('t1', 'search_course_library', { query: '线性代数' }), call('t2', 'websearch', { query: 'q' }), call('t3', 'webfetch', { url: 'https://example.com' }), call('t4', 'read', { path: '/courses/course-1/transcript' })] }), () => ({ text: '按通用知识回答。' })];
  const denied = await complete(enqueue(1));
  assertTools(seenTools.at(-2), false, false);
  for (const name of ['search_course_library', ...webTools]) {
    const denial = denied.progress.tools.find(tool => tool.name === name);
    assert.equal(denial?.status, 'error', name);
    assert.match(String(denial.result), /tool_not_available/);
  }
  assert.match(String(denied.progress.tools.find(tool => tool.name === 'read')?.result), /关闭课程引用/);
  assert.deepEqual(webCalls, []);

  session(2, { webSearchEnabled: true });
  await answer(2, false, true);
  session(3, { courseReferenceEnabled: true });
  await answer(3, true, false);
  session(4, { courseReferenceEnabled: true, webSearchEnabled: true });
  await answer(4, true, true);
  session(4, { courseReferenceEnabled: false, webSearchEnabled: false });
  await answer(4, false, false);
  await answer(2, false, true);

  console.log('chat capability toggles: ok');
} finally { await runner.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }

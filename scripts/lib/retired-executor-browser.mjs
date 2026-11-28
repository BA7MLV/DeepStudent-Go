import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chromium, webkit } from 'playwright';
import { executorSnapshot, withNativeExecutorFixture } from './native-executor-fixture.mjs';

export async function assertRetiredExecutorInBrowser(kind, methods) {
  const engines = Object.entries({ chromium, webkit }).filter(([name]) => !process.env.BROWSER || process.env.BROWSER === name);
  assert.ok(engines.length, `Unknown BROWSER: ${process.env.BROWSER}`);
  await withNativeExecutorFixture(`retired-executor-${kind}`, async ({ base, store, owner, cookie, epoch, put }) => {
    const id = crypto.randomUUID(), at = new Date().toISOString();
    store.db.prepare("INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,executor,created_at,updated_at) VALUES(?,?,?,?,?,'{}','running','browser',?,?)")
      .run(id, owner, id, kind, 'session:42', at, at);
    put('chatSessions', 42, { id: 42, title: 'Retained history', videoId: '', createdAt: 1 });
    const before = executorSnapshot(store, owner);
    for (const [browserName, engine] of engines) {
      const browser = await engine.launch();
      try {
        const context = await browser.newContext();
        await context.addCookies([{ name: 'wangke_session', value: cookie.split('=')[1], url: base }]);
        const page = await context.newPage();
        await page.goto(`${base}/api/v1/health`);
        const response = await page.evaluate(async ({ id, methods, epoch }) => {
          const headers = { 'content-type': 'application/json', 'x-wangke-data-epoch': epoch };
          const post = (path, payload) => fetch(path, { method: 'POST', headers, body: JSON.stringify(payload) });
          const retired = await Promise.all(methods.map(async method => {
            const result = await post(`/api/executorRuntime/${method}`, { type: 'client-request', rpcId: crypto.randomUUID(), method: `executorRuntime/${method}`, payload: { args: { request: { taskId: id } } } });
            return [result.status, await result.json()];
          }));
          const commands = await post(`/api/v1/cloud/tasks/${id}/commands`, { action: 'answerAsk', nonce: crypto.randomUUID(), value: 'Retired' });
          const read = await fetch(`/api/v1/cloud/tasks/${id}`);
          const mux = await new Promise(resolve => {
            const ws = new WebSocket(new URL('/api/remote.mux', location.href.replace(/^http/, 'ws')), ['wangke-executor']);
            const timer = setTimeout(() => { ws.close(); resolve('timeout'); }, 4000);
            ws.onerror = () => { clearTimeout(timer); resolve('refused'); };
            ws.onopen = () => { clearTimeout(timer); ws.close(); resolve('opened'); };
          });
          return { retired, command: [commands.status, await commands.json()], read: read.status, mux };
        }, { id, methods, epoch });
        assert.deepEqual(response.retired, methods.map(() => [410, { error: 'executor_runtime_retired' }]));
        assert.deepEqual(response.command, [409, { error: 'legacy_executor_read_only' }]);
        assert.equal(response.read, 200, 'historical task observation remains available');
        assert.equal(response.mux, 'refused');
      } finally { await browser.close(); }
      assert.deepEqual(executorSnapshot(store, owner), before, `${browserName}: retired writes did not change SQLite`);
    }
    console.log(`PASS (${engines.map(([name]) => name).join(', ')}): retired ${kind} browser worker has no HTTP/mux writes or SQLite effects`);
  });
}

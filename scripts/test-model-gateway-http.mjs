import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { DatabaseStore } from '../apps/api/src/storage/database.ts';
import { CloudConfiguration } from '../apps/api/src/cloud/config.ts';
import { CloudRecords } from '../apps/api/src/cloud/records.ts';
import { registerCloudRoutes } from '../apps/api/src/cloud/routes.ts';
import { recordsEpoch } from '../apps/api/src/realtime/record-projections.ts';

test('HTTP Gateway: canonical/native isolation, route preview, ordinary metering and Preset CAS', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-http-'));
  const store = new DatabaseStore(path.join(directory, 'db.sqlite')), app = Fastify();
  const previous = process.env.CLOUD_WORKER_DISABLED; process.env.CLOUD_WORKER_DISABLED = '1';
  try {
    store.db.prepare('INSERT INTO users(id,name,created_at) VALUES(?,?,?)').run('owner', 'fixture', new Date().toISOString());
    const configuration = new CloudConfiguration(store, directory), calls = [];
    let epoch = recordsEpoch(store), onFetch;
    const ref = { providerId: 'fixture', model: 'fixture-model' };
    configuration.save('owner', { ...configuration.get('owner'), providers: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://fixture.invalid/v1', apiKey: 'private-fixture-key', protocol: 'openai-chat', catalogId: '', serves: ['chat'] }], llmModel: ref });
    registerCloudRoutes(app, { store, configuration, records: new CloudRecords(store), filesDir: directory, maxFileBytes: 1024,
      requireAuth: (_request) => ({ id: 'owner' }), checkOrigin: () => true,
      fetch: async (url, init) => {
        calls.push({ url, init });
        const scripted = await onFetch?.();
        if (scripted) return scripted;
        if (String(url).endsWith('/models')) return Response.json({ data: [{ id: ref.model }] });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'private-fixture-output' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
      },
    });
    const request = (url, payload, method = 'POST', headers = { 'x-wangke-data-epoch': epoch }) => app.inject({ method, url: `/api/v1/cloud${url}`, headers, ...(payload ? { payload } : {}) });
    let response = await request('/model-gateway/request', { purpose: 'chat', messages: [{ role: 'user', content: 'private-fixture-prompt' }] });
    assert.equal(response.statusCode, 200); assert.equal(response.json().providerId, 'fixture');
    assert.equal(calls[0].init.headers.authorization, 'Bearer private-fixture-key');
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM model_observations').get().n, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM bot_requests').get().n, 0, 'ordinary requests never debit Bot budgets');
    for (const extras of [{ owner: 'other' }, { baseUrl: 'https://attacker.invalid' }, { headers: { authorization: 'attacker' } }]) {
      response = await request('/model-gateway/request', { purpose: 'chat', ...extras }); assert.equal(response.statusCode, 400);
    }
    assert.equal(calls.length, 1);
    response = await request('/model-gateway/preview', { purpose: 'bot' }); assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /private-fixture-key|https:/); assert.equal(calls.length, 1);
    response = await request('/model-gateway/status', undefined, 'GET'); assert.equal(response.statusCode, 200);
    assert.ok(response.json().recentRoutes.length >= 2);
    assert.doesNotMatch(response.body, /private-fixture-(key|prompt|output)|https:/);
    const config = configuration.get('owner');
    const payload = { modelRevision: config.modelRevision, modelPresets: [...config.modelPresets, { id: 'named', name: 'Named', purposes: ['bot'], candidates: [{ ref }] }], modelRoutes: { byPurpose: { bot: 'named' } } };
    response = await request('/model-presets', { ...payload, modelRevision: undefined }, 'PUT'); assert.equal(response.statusCode, 400);
    response = await request('/model-presets', payload, 'PUT'); assert.equal(response.statusCode, 200);
    response = await request('/model-presets', payload, 'PUT'); assert.equal(response.statusCode, 409);
    response = await request('/model-gateway/preview', { purpose: 'bot' }); assert.equal(response.json().presetId, 'named');
    response = await request('/model-gateway/providers/fixture/chat/completions', { model: ref.model, messages: [{ role: 'user', content: 'fixture' }] });
    assert.equal(response.statusCode, 200); assert.equal(calls.length, 2);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM model_observations').get().n, 2);
    const snapshot = () => Object.fromEntries(['model_observations', 'cloud_audit', 'bot_requests'].map(table => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const requests = [
      ['/model-gateway/request', { purpose: 'chat', messages: [{ role: 'user', content: 'fixture' }] }],
      ['/models/fixture/chat/completions', { model: ref.model, messages: [{ role: 'user', content: 'fixture' }] }],
    ];
    const before = snapshot();
    for (const headers of [{}, { 'x-wangke-data-epoch': crypto.randomUUID() }]) {
      for (const [url, payload] of requests) {
        response = await request(url, payload, 'POST', headers);
        assert.equal(response.statusCode, 409, response.body);
        assert.deepEqual(response.json(), { error: 'records_generation_changed' });
      }
    }
    assert.deepEqual(snapshot(), before);
    assert.equal(calls.length, 2);
    response = await request('/models/fixture/models', undefined, 'GET', {});
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data[0].id, ref.model);
    assert.deepEqual(snapshot(), before, 'discovery does not persist audit or usage');

    for (const [url, payload] of requests) {
      let rotateSnapshot;
      const priorCalls = calls.length;
      onFetch = async () => {
        rotateSnapshot = snapshot();
        store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(crypto.randomUUID());
      };
      response = await request(url, payload);
      assert.equal(response.statusCode, 409, response.body);
      assert.deepEqual(response.json(), { error: 'records_generation_changed' });
      assert.equal(calls.length, priorCalls + 1, 'the admitted provider request is not replayed');
      assert.equal(rotateSnapshot.model_observations.at(-1).status, 'inflight');
      assert.deepEqual(snapshot(), rotateSnapshot, 'late completion does not mutate admitted usage or append audit');
      epoch = recordsEpoch(store);
    }
    onFetch = undefined;
    response = await request(...requests[0]);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(snapshot().model_observations.at(-1).status, 'completed');

    let upstream;
    const encoder = new TextEncoder();
    onFetch = () => new Response(new ReadableStream({ start(controller) {
      upstream = controller;
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"before rotation"}}]}\n\n'));
    } }), { headers: { 'content-type': 'text/event-stream' } });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const stream = await fetch(`${origin}/api/v1/cloud${requests[1][0]}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wangke-data-epoch': epoch }, body: JSON.stringify({ ...requests[1][1], stream: true }), signal: AbortSignal.timeout(5000) });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(), /before rotation/);
    const beforeStreamRotation = snapshot();
    assert.equal(beforeStreamRotation.model_observations.at(-1).status, 'inflight');
    store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(crypto.randomUUID());
    upstream.enqueue(encoder.encode('data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n'));
    upstream.close();
    const afterRotation = await reader.read().catch(error => ({ error }));
    assert.ok(afterRotation.done || afterRotation.error, 'an already-started stream closes without emitting late data');
    assert.deepEqual(snapshot(), beforeStreamRotation, 'stream termination does not persist late usage or audit');
  } finally { await app.close(); store.close(); if (previous === undefined) delete process.env.CLOUD_WORKER_DISABLED; else process.env.CLOUD_WORKER_DISABLED = previous; fs.rmSync(directory, { recursive: true, force: true }); }
});

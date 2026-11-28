import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { DatabaseStore } from '../storage/database.js';
import type { AuthUserRow } from '../storage/row-schema.js';
import { writeGenerationCurrent } from '../realtime/write-generation.js';
import type { PluginWriteDispatch } from './service.js';

export function pluginHttpWrites(store: DatabaseStore, request: FastifyRequest, user: AuthUserRow, identity: () => AuthUserRow | null): PluginWriteDispatch {
  const epoch = request.headers['x-wangke-data-epoch'];
  const account = request.headers['x-wangke-account'];
  const assertActive = () => {
    const current = identity();
    if (!current || current.id !== user.id || current.session_id !== user.session_id || current.token_id !== user.token_id) throw new Error('unauthorized');
    if (account !== undefined && account !== user.id) throw new Error('plugin_account_denied');
    if (!writeGenerationCurrent(store, epoch)) throw new Error('records_generation_changed');
  };
  return async (run, atomic) => {
    if (typeof epoch !== 'string' || !epoch) throw new Error('records_generation_changed');
    assertActive();
    const id = crypto.randomUUID(), fence = { epoch, assertActive };
    const value = await store.systemFiles.withOperation(user.id, id, () => {
      if (atomic !== 'sqlite') return run(assertActive);
      return store.db.transaction(() => {
        assertActive();
        const value = run(assertActive);
        if (value && typeof (value as { then?: unknown }).then === 'function') throw new Error('atomic_handler_must_be_synchronous');
        assertActive();
        return value;
      }).immediate();
    }, fence);
    assertActive();
    store.systemFiles.flush({ owner: user.id, id }, fence);
    return value;
  };
}

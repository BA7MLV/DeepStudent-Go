import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseStore } from '../storage/database.js';

export function writeGenerationCurrent(store: DatabaseStore, epoch: string | string[] | undefined) {
  if (typeof epoch !== 'string' || !epoch) return false;
  const current = store.db.prepare("SELECT value FROM app_state WHERE key='records-epoch'").get() as { value: string } | undefined;
  return current?.value === epoch;
}

export function admitWriteGeneration(store: DatabaseStore, request: FastifyRequest, reply: FastifyReply) {
  if (writeGenerationCurrent(store, request.headers['x-wangke-data-epoch'])) return true;
  reply.code(409).send({ error: 'records_generation_changed' });
  return false;
}

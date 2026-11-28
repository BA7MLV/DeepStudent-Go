import type { RuntimeJson, RuntimeRecordHead } from '@wangke/contracts/client-runtime';
import type { ClientRuntime } from '@wangke/client-core';

export function decodeRecordHead(value: RuntimeJson): RuntimeRecordHead {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    typeof value.epoch !== 'string' || !value.epoch || typeof value.version !== 'number' ||
    !Number.isSafeInteger(value.version) || value.version < 0) throw new Error('protocol_record_head');
  return { epoch: value.epoch, version: value.version };
}

// No result bodies are retained here. HTTP and WS only share the last observed
// generation fence of this runtime; neither can grant command write authority.
const heads = new WeakMap<ClientRuntime, RuntimeRecordHead>();
export const currentRecordHead = (runtime: ClientRuntime) => heads.get(runtime);

export function publishRecordHead(runtime: ClientRuntime, head: RuntimeRecordHead) {
  const previous = heads.get(runtime);
  if (previous?.epoch === head.epoch && previous.version >= head.version) return;
  heads.set(runtime, head);
}

export async function readRecordHead(runtime: ClientRuntime, guard: () => void) {
  const before = currentRecordHead(runtime);
  const { value } = await runtime.read({ kind: 'recordHead' });
  guard();
  const head = decodeRecordHead(value), latest = currentRecordHead(runtime);
  if (latest && latest.epoch !== head.epoch && latest.epoch !== before?.epoch) throw new Error('records_generation_changed');
  if (latest?.epoch === head.epoch && latest.version > head.version) throw new Error('collection_snapshot_changed');
  publishRecordHead(runtime, head);
  return head;
}

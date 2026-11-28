import { accountLifecycle, type AccountLifetime } from './account-lifecycle';
import { cloud } from '../cloud/state';

type TaskOrigin = 'courseChat' | 'direct';
const commands = new WeakMap<AccountLifetime, Map<string, TaskOrigin>>();

/** Only mint new IDs here. Neither a caller-supplied UUID nor a local row
 * grants dispatch permission, even if it matches the current data generation. */
export function newTaskOperation(origin: TaskOrigin) {
  const lifetime = accountLifecycle.current();
  if (!lifetime || !cloud.enabled || cloud.userId !== lifetime.account) throw new Error('client_unauthenticated');
  lifetime.assertCurrent();
  let ids = commands.get(lifetime);
  if (!ids) {
    ids = new Map();
    commands.set(lifetime, ids);
    lifetime.own(() => { commands.delete(lifetime); });
  }
  const id = crypto.randomUUID();
  ids.set(id, origin);
  return id;
}

export function taskOperationOrigin(lifetime: AccountLifetime, id: string) {
  lifetime.assertCurrent();
  return commands.get(lifetime)?.get(id);
}

export function retireTaskOperation(lifetime: AccountLifetime, id: string) {
  commands.get(lifetime)?.delete(id);
}

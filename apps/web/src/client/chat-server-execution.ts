import type { RuntimeTaskSubmit } from '@wangke/contracts/client-runtime';
import type { CloudTask } from '@wangke/contracts/cloud';
import { cloud } from '../cloud/state';
import { accountLifecycle } from './account-lifecycle';
import { db } from '../store/db';
import { submitClaimedCourseTask, cancelResourceTasks, commandChatTask } from '../cloud/tasks';
import { serverRuntime, isCurrentServerRuntime } from './bootstrap';
import { dataGeneration, generationChanged } from './data-generation';

/** Server carrier only. There is deliberately no Local import or fallback on a
 * transport/auth/admission failure. Receipts are read from the server. */
export function createServerChatExecution() {
  const account = cloud.userId, database = db, lifetime = accountLifecycle.current();
  const current = () => cloud.enabled && cloud.userId === account && database === db && lifetime?.account === account && lifetime.current();
  const check = () => { if (!current()) throw new Error('client_account_changed'); };
  return {
    current,
    async receipt(operationId: string) {
      check();
      const runtime = await serverRuntime(account);
      check();
      if (!isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
      const receipt = await runtime.taskAdmission(operationId);
      check();
      if (!isCurrentServerRuntime(runtime) || runtime.signal.aborted) throw new Error('client_account_changed');
      return receipt as { status: string; task?: CloudTask };
    },
    async submit(request: RuntimeTaskSubmit, canDispatch: () => boolean) {
      check();
      if (!lifetime || request.epoch !== dataGeneration(lifetime)) throw new Error(generationChanged);
      if (!canDispatch()) throw new Error('client_exit_review_open');
      // Only the lock/claim winner may interrupt. An accepted-receipt recovery
      // must not cancel the very task it is recovering (or another tab's work).
      if (request.input.mode === 'steer' && typeof request.input.sessionId === 'number') {
        await stopServerChat(request.input.sessionId, canDispatch);
        check();
      }
      const task = await submitClaimedCourseTask(lifetime, request, canDispatch);
      check();
      return task;
    },
  };
}

export const stopServerChat = (sessionId: number, canDispatch?: () => boolean) => cancelResourceTasks(`session:${sessionId}`, undefined, canDispatch);
export const commandServerChat = commandChatTask;

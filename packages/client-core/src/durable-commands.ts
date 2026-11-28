/** Ports deliberately contain no React, browser globals, cache or storage API. */
export interface DurableCommand<Request> { operationId: string; request: Request; state: 'queued' | 'uncertain' | 'conflict'; error?: string; entities?: string[] }
export interface CommandJournal<Request> {
  list(): Promise<DurableCommand<Request>[]>;
  save(command: DurableCommand<Request>): Promise<void>;
  remove(operationId: string): Promise<void>;
  /** Keep an overlay until the acknowledged authoritative versions arrive. */
  acknowledge?(operationId: string, value: unknown): Promise<void>;
}
export type CommandReceipt = { status: 'missing' | 'pending' | 'uncertain' | 'failed'; code?: string } | { status: 'completed'; value: unknown };
interface DrainOptions<Request> {
  operationId?: string;
  reconcileOnly?: boolean;
  canSend?(request: Request): boolean;
}
/** Every send is preceded by a receipt lookup. Uncertain external effects never
 * auto-replay. The caller declares whether an endpoint is durably SQL-idempotent. */
export class DurableCommands<Request> {
  private flight?: Promise<void>;
  private disposed = false;
  constructor(private readonly journal: CommandJournal<Request>, private readonly port: {
    receipt(operationId: string): Promise<CommandReceipt>;
    send(request: Request): Promise<unknown>;
    current(): boolean;
    replaySafe: boolean;
    isolateFailures?: boolean;
  }) {}
  private guard() { if (this.disposed || !this.port.current()) throw new Error('client_account_changed'); }
  drain(options: DrainOptions<Request> = {}): Promise<void> {
    // Serialize each caller's scope and permission. Joining an existing drain
    // must not promote it to a different action or refresh its dispatch permit.
    const previous = this.flight;
    const work = (async () => {
      if (previous) await previous.catch(() => {});
      await this.run(options);
    })().finally(() => { if (this.flight === work) this.flight = undefined; });
    return this.flight = work;
  }
  private async run({ operationId, reconcileOnly, canSend }: DrainOptions<Request>) {
    this.guard();
    const blocked = new Set<string>();
    const acknowledge = async (operationId: string, value: unknown) => {
      this.guard();
      if (this.journal.acknowledge) await this.journal.acknowledge(operationId, value);
      else await this.journal.remove(operationId);
    };
    for (const command of await this.journal.list()) {
      this.guard();
      if (operationId !== undefined && command.operationId !== operationId) continue;
      if (reconcileOnly && command.state !== 'uncertain') continue;
      if (this.port.isolateFailures && (command.state === 'conflict' || command.entities?.some(key => blocked.has(key)))) {
        command.entities?.forEach(key => blocked.add(key)); continue;
      }
      if (command.state === 'conflict') throw new Error(command.error ?? 'command_conflict');
      let attempted = false;
      try {
        const receipt = await this.port.receipt(command.operationId); this.guard();
        if (receipt.status === 'completed') { await acknowledge(command.operationId, receipt.value); continue; }
        if (reconcileOnly) continue;
        if (canSend?.(command.request) === false) return;
        if (receipt.status !== 'missing' || command.state === 'uncertain' && !this.port.replaySafe) throw new Error('command_requires_reconciliation');
        await this.journal.save({ ...command, state: 'uncertain' }); this.guard();
        if (canSend?.(command.request) === false) {
          await this.journal.save(command);
          return;
        }
        attempted = true;
        const value = await this.port.send(command.request); this.guard();
        await acknowledge(command.operationId, value);
      } catch (error) {
        // Never write an old account's error into a newly selected journal.
        this.guard();
        if (reconcileOnly || !attempted && canSend?.(command.request) === false) throw error;
        const conflict = ['client/record-conflict', 'client/conflict', ...(this.port.isolateFailures ? ['client/domain', 'gateway/forbidden', 'gateway/unauthorized'] : [])].includes((error as { code?: string }).code ?? '');
        await this.journal.save({ ...command, state: conflict ? 'conflict' : 'uncertain', error: error instanceof Error ? error.message : String(error) });
        if (!this.port.isolateFailures) throw error;
        command.entities?.forEach(key => blocked.add(key));
      }
    }
  }
  dispose() { this.disposed = true; }
}

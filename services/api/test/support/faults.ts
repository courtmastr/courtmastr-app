// Fault injection for the DynamoDB client behind a Table (test support only): simulates a Lambda that dies part way
// through a unit of work. Once the kill rule matches a command, that command and every later one fail, the way a
// process that timed out or crashed sends nothing more. `revive()` brings the "next invocation" back.
import type { Table } from '../../src/data/table';

export interface SentCommand {
  /** The lib-dynamodb command class name: BatchWriteCommand, TransactWriteCommand, PutCommand ... */
  readonly name: string;
  readonly input: Record<string, unknown>;
}

type Send = (command: object) => Promise<unknown>;

/**
 * What one test may do with the injector. Bound to the test that opened it: once `FaultInjector.endTest()` ran (in
 * `afterEach`), every call throws. A test that timed out keeps running in the background; without this its next
 * `killWhen` would arm a kill rule inside the NEXT test and fail that test's requests (CI, DynamoDB Local).
 */
export interface FaultSession {
  /** From the first command the rule matches on, every command fails. */
  killWhen(rule: (command: SentCommand) => boolean): void;
  readonly killed: boolean;
  revive(): void;
}

export class FaultInjector {
  private rule: ((command: SentCommand) => boolean) | null = null;
  private dead = false;
  private epoch = 0;
  private readonly original: Send;

  constructor(private readonly table: Table) {
    const client = table.client as { send: Send };
    this.original = client.send.bind(client);
    client.send = async (command: object): Promise<unknown> => {
      const sent: SentCommand = { name: command.constructor.name, input: (command as { input: Record<string, unknown> }).input };
      if (!this.dead && this.rule?.(sent)) this.dead = true;
      if (this.dead) throw new Error(`injected fault: the process died before ${sent.name}`);
      return this.original(command);
    };
  }

  /** Opens the calling test's session (call it inside the test body, keep it in a local). */
  session(): FaultSession {
    const epoch = this.epoch;
    const isDead = (): boolean => this.dead;
    const live = (): void => {
      if (epoch !== this.epoch) throw new Error('fault session used after its test finished (the test timed out?)');
    };
    return {
      killWhen: (rule) => {
        live();
        this.rule = rule;
        this.dead = false;
      },
      get killed() {
        live();
        return isDead();
      },
      revive: () => {
        live();
        this.rule = null;
        this.dead = false;
      },
    };
  }

  /** afterEach: disarms any rule and invalidates every session opened so far. */
  endTest(): void {
    this.epoch += 1;
    this.rule = null;
    this.dead = false;
  }

  restore(): void {
    (this.table.client as { send: Send }).send = this.original;
  }
}

type WriteRequest = { PutRequest?: { Item: Record<string, unknown> }; DeleteRequest?: { Key: Record<string, unknown> } };

const batchRequests = (command: SentCommand): WriteRequest[] =>
  Object.values((command.input.RequestItems ?? {}) as Record<string, WriteRequest[]>).flat();

/** A BatchWriteItem of undo-journal chunks only (written before, or deleted after, the destructive batches). */
export const isJournalBatch = (command: SentCommand): boolean =>
  command.name === 'BatchWriteCommand' &&
  batchRequests(command).every((r) => r.PutRequest?.Item.type === 'BracketJournal' || String(r.DeleteRequest?.Key.SK ?? '').startsWith('JRNL#'));

/** A BatchWriteItem of the bulk flush itself (bracket records, MatchStates, MatchRefs). */
export const isFlushBatch = (command: SentCommand): boolean => command.name === 'BatchWriteCommand' && !isJournalBatch(command);

/**
 * Kills a bulk flush at batch boundary `boundary`: the first `boundary` flush batches succeed, then the process dies
 * before the next batch, or, when every batch went through (`boundary` = number of batches), before the finalize
 * transaction.
 */
export const afterFlushBatches = (boundary: number): ((command: SentCommand) => boolean) => {
  let batches = 0;
  return (command) => {
    if (isFlushBatch(command)) {
      if (batches >= boundary) return true;
      batches += 1;
      return false;
    }
    return command.name === 'TransactWriteCommand' && batches > 0 && batches >= boundary;
  };
};

/** Counts the flush batches a unit of work sends (to parametrise the boundaries). */
export const countFlushBatches = (faults: FaultSession): { readonly count: () => number } => {
  let batches = 0;
  faults.killWhen((command) => {
    if (isFlushBatch(command)) batches += 1;
    return false;
  });
  return { count: () => batches };
};

/** Kills a recovery after `writes` restore writes (PutItem / DeleteItem) went through. */
export const afterRestoreWrites = (writes: number): ((command: SentCommand) => boolean) => {
  let seen = 0;
  return (command) => {
    if (command.name !== 'PutCommand' && command.name !== 'DeleteCommand') return false;
    if (seen >= writes) return true;
    seen += 1;
    return false;
  };
};

const MAX_UPDATES_PER_TURN = 16;
const TARGET_TURN_MS = 8;

export class DocumentSyncScheduler {
  private completedUpdates = 0;
  private turnStartedAt = performance.now();
  private pendingYield?: Promise<void>;

  public afterUpdate(): Promise<void> | undefined {
    if (this.pendingYield) {
      return this.pendingYield;
    }

    this.completedUpdates++;
    if (
      this.completedUpdates < MAX_UPDATES_PER_TURN &&
      performance.now() - this.turnStartedAt < TARGET_TURN_MS
    ) {
      return;
    }

    // Promise continuations alone can keep the worker from receiving query
    // messages. Post one task shared by all document sync streams, without
    // waiting for queries or depending on background timer throttling.
    this.pendingYield = new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.addEventListener(
        'message',
        () => {
          port1.close();
          port2.close();
          this.completedUpdates = 0;
          this.turnStartedAt = performance.now();
          this.pendingYield = undefined;
          resolve();
        },
        { once: true }
      );
      port1.start();
      port2.postMessage(null);
    });

    return this.pendingYield;
  }
}

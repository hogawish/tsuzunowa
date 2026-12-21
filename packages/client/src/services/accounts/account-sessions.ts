import AsyncLock from 'async-lock';

/**
 * A per-device session revision survives account service creation and removal.
 * The account ID is only known after authentication responds, so a request
 * captures the clock before it starts, then compares the returned account's
 * most recent change under its own lock.
 */
export class AccountSessions {
  private revision = 0;
  private readonly changedAt = new Map<string, number>();
  private readonly lock = new AsyncLock();

  public capture(): number {
    return this.revision;
  }

  public isCurrent(accountId: string, revision: number): boolean {
    return (this.changedAt.get(accountId) ?? 0) <= revision;
  }

  public advance(accountId: string): void {
    this.changedAt.set(accountId, ++this.revision);
  }

  public run<T>(accountId: string, action: () => Promise<T>): Promise<T> {
    return this.lock.acquire(accountId, action);
  }
}

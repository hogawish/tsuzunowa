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
  private readonly confirmedAt = new Map<string, number>();
  private readonly lock = new AsyncLock();

  /** Every request gets its own place in the order. */
  public capture(): number {
    return ++this.revision;
  }

  public isCurrent(accountId: string, revision: number): boolean {
    return (this.changedAt.get(accountId) ?? 0) <= revision;
  }

  public advance(accountId: string): void {
    this.changedAt.set(accountId, ++this.revision);
  }

  /**
   * Records that the person belongs to a workspace: now, or when the request
   * whose answer says so was made.
   */
  public confirmWorkspace(userId: string, revision = ++this.revision): void {
    this.confirmedAt.set(
      userId,
      Math.max(revision, this.confirmedAt.get(userId) ?? 0)
    );
  }

  /**
   * Whether an answer without this workspace means that the person left it.
   * An answer requested before they were last known to be in it does not.
   */
  public canRemoveWorkspace(userId: string, revision: number): boolean {
    return (this.confirmedAt.get(userId) ?? 0) <= revision;
  }

  public run<T>(accountId: string, action: () => Promise<T>): Promise<T> {
    return this.lock.acquire(accountId, action);
  }
}

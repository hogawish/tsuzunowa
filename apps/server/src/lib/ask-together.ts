type Question<T, R> = {
  item: T;
  resolve: (answer: R) => void;
  reject: (error: unknown) => void;
};

/**
 * Answers those who ask the same at the same time together. The first one is
 * answered at once. Those who ask meanwhile share the next answer, which is
 * only looked up after all of them have asked, so it is never older than the
 * question.
 */
export class AskTogether<T, R> {
  private readonly waiting = new Map<string, Question<T, R>[]>();

  constructor(
    private readonly answer: (key: string, items: T[]) => Promise<R>
  ) {}

  public ask(key: string, item: T): Promise<R> {
    return new Promise((resolve, reject) => {
      const question = { item, resolve, reject };
      const waiting = this.waiting.get(key);
      if (waiting) {
        waiting.push(question);
        return;
      }
      this.waiting.set(key, [question]);
      void this.run(key);
    });
  }

  private async run(key: string) {
    for (;;) {
      const questions = this.waiting.get(key)!.splice(0);
      if (questions.length === 0) break;
      try {
        const answer = await this.answer(
          key,
          questions.map(({ item }) => item)
        );
        for (const { resolve } of questions) resolve(answer);
      } catch (error) {
        for (const { reject } of questions) reject(error);
      }
    }
    this.waiting.delete(key);
  }
}

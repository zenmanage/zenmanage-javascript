/**
 * Run `work`, and stop waiting for it after `seconds`. Then this rejects, `onTimeout` is called to
 * stop the work if that is possible, and whatever the work still brings is ignored.
 */
export function withTimeout<T>(
  name: string,
  seconds: number,
  work: () => Promise<T>,
  onTimeout?: () => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    // Before the timer, so that work that throws at once doesn't leave one behind. Wrapped,
    // because a custom cache written in JavaScript may answer without a promise.
    const working = Promise.resolve(work());

    const timer = setTimeout(() => {
      reject(new Error(`${name} timed out after ${seconds} seconds`));
      onTimeout?.();
    }, seconds * 1000);

    working
      .finally(() => {
        clearTimeout(timer);
      })
      .then(resolve, reject);
  });
}

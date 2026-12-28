/**
 * Run `work`, and stop waiting for it after `seconds`. Then this rejects, `onTimeout` is called to
 * stop the work if that is possible, and whatever the work still brings is ignored.
 */
export async function withTimeout<T>(
  name: string,
  seconds: number,
  work: () => Promise<T>,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${name} timed out after ${seconds} seconds`));
      onTimeout?.();
    }, seconds * 1000);
  });

  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

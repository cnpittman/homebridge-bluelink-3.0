// Rejects if the promise has not settled within `ms`. The underlying work is
// not cancelled - this only stops a caller from waiting on it forever. Used
// around bluelinky calls, whose HTTP client has no timeout: one request
// Hyundai never answers would otherwise leave a status poll or command
// "in progress" for good, blocking every later one for that vehicle.
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms / 1000}s`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function brandName(brand: string | undefined): string {
  return brand === 'kia' ? 'Kia' : 'Hyundai';
}

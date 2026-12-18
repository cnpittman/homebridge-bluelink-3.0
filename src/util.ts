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

// Reduce an error to text that is safe to log. Never hand an error from
// bluelinky to the logger whole: its HTTP client attaches the request it
// made, and for a sign-in that request carries the account password, which
// the logger then prints in plain text - into homebridge.log, and into any
// log pasted into a bug report.
export function describeError(error: unknown): string {
  if (typeof error === 'string') {
    return tidy(error);
  }
  if (error === null || error === undefined) {
    // bluelinky's Canadian client rejects with `e.message` of a string,
    // which is undefined.
    return 'Unknown error (no reason given)';
  }
  if (typeof error !== 'object') {
    return String(error);
  }
  const e = error as ErrorLike & { source?: ErrorLike; cause?: unknown };
  const parts = [summarise(e)];
  const code = textCode(e.code) ?? textCode(e.source?.code);
  if (code && !parts[0].includes(code)) {
    parts.push(`(${code})`);
  }
  const status = e.statusCode ?? e.source?.statusCode;
  if (typeof status === 'number' && !parts[0].includes(`${status}`)) {
    parts.push(`[HTTP ${status}]`);
  }
  // fetch reports every network failure as "fetch failed" and keeps the
  // actual reason - DNS, refused, reset, certificate - on `cause`. One level
  // only, and only its text.
  if (e.cause && typeof e.cause === 'object') {
    const cause = e.cause as ErrorLike;
    const causeCode = textCode(cause.code);
    const causeText = summarise(cause);
    parts.push(
      `- caused by ${
        causeCode && !causeText.includes(causeCode) ? `${causeCode}: ` : ''
      }${causeText}`,
    );
  }
  return parts.join(' ');
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  statusCode?: unknown;
}

function summarise(e: ErrorLike): string {
  const name =
    typeof e.name === 'string' && e.name !== 'Error' ? `${e.name}: ` : '';
  const message =
    typeof e.message === 'string' && e.message ? e.message : 'Unknown error';
  return name + tidy(message);
}

// Only string codes (ETIMEDOUT, ENOTFOUND). A DOMException's is a number
// that means nothing to a reader.
function textCode(code: unknown): string | undefined {
  return typeof code === 'string' && code ? code : undefined;
}

// bluelinky builds its messages from the URL it called and the response it
// got. Sign-in redirects carry one-time codes in the query string, and a
// response can be a whole HTML page.
const MAX_MESSAGE_LENGTH = 400;
function tidy(message: string): string {
  const stripped = message.replace(
    /(https?:\/\/[^\s?"']+)\?[^\s"']*/g,
    '$1?...',
  );
  return stripped.length > MAX_MESSAGE_LENGTH
    ? `${stripped.slice(0, MAX_MESSAGE_LENGTH)}...`
    : stripped;
}

// Bounds every outbound Google call. Internal: not part of /core.
import { GoogleTimeoutError, InvalidConfigError } from "./errors.js";
import type { OAuthGateway } from "./oauth/gateway.js";

/** How long one request to Google may take unless `requestTimeoutMs` says otherwise. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** The longest delay `setTimeout` honours; anything above fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export function resolveRequestTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REQUEST_TIMEOUT_MS;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw new InvalidConfigError(
      "requestTimeoutMs must be a positive number of milliseconds",
    );
  }
  return value;
}

/**
 * Runs `run` and rejects with `GoogleTimeoutError` if it has not settled within
 * `timeoutMs`. The signal handed to `run` is aborted after the caller has been
 * rejected, so the timeout error always wins over whatever the aborted request
 * throws. A plain timer (not `AbortSignal.timeout`) so fake timers drive it.
 */
export function withDeadline<T>(
  operation: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      reject(new GoogleTimeoutError(operation, timeoutMs));
      controller.abort();
    }, timeoutMs);
    const settle =
      <V>(done: (v: V) => void) =>
      (v: V): void => {
        clearTimeout(timer);
        done(v);
      };
    // Promise.resolve().then: a synchronous throw from `run` is a rejection too.
    Promise.resolve()
      .then(() => run(controller.signal))
      .then(settle(resolve), settle(reject));
  });
}

/** The gateway with every method under the deadline. */
export function boundGateway(
  gateway: OAuthGateway,
  timeoutMs: number,
): OAuthGateway {
  return {
    exchangeCode: (p) =>
      withDeadline("oauth.exchange_code", timeoutMs, (signal) =>
        gateway.exchangeCode({ ...p, signal }),
      ),
    verifyIdToken: (p) =>
      withDeadline("oauth.verify_id_token", timeoutMs, (signal) =>
        gateway.verifyIdToken({ ...p, signal }),
      ),
    refreshAccessToken: (p) =>
      withDeadline("oauth.refresh_token", timeoutMs, (signal) =>
        gateway.refreshAccessToken({ ...p, signal }),
      ),
    revokeToken: (token) =>
      withDeadline("oauth.revoke_token", timeoutMs, (signal) =>
        gateway.revokeToken(token, { signal }),
      ),
  };
}

/**
 * A service transport (Gmail, Calendar, Sheets) with every method under the
 * deadline. Each method takes one params object; it gains the abort `signal`.
 * Timeouts are named `<service>.<method>`.
 */
export function boundTransport<T extends object>(
  transport: T,
  service: string,
  timeoutMs: number,
): T {
  return new Proxy(transport, {
    get(target, prop, receiver) {
      const member: unknown = Reflect.get(target, prop, receiver);
      if (typeof member !== "function" || typeof prop !== "string") {
        return member;
      }
      return (params: object, ...rest: unknown[]) =>
        withDeadline(`${service}.${prop}`, timeoutMs, (signal) =>
          (member as (...a: unknown[]) => Promise<unknown>).call(
            target,
            { ...params, signal },
            ...rest,
          ),
        );
    },
  });
}

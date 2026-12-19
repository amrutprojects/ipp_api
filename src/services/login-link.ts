import { logger } from '../lib/logger';

/*
 * LMS Lite's Staff Sign-in Link API (POST <application address>/api/auth/login-link), used by External Integration
 * (docs/EXTERNAL_INTEGRATION.md). IPP's API sends the staff member's e-mail and password there, from the server and only over
 * https (never from the browser), and gets back a one-time sign-in link, which the browser then opens. LMS Lite checks the
 * credentials as its normal staff sign-in does, and alone decides the link's lifetime and its own rate limits (its own
 * settings, not IPP's). Nothing here logs the password, the answer's body or the link.
 */
export const LOGIN_LINK_PATH = '/api/auth/login-link';
/* Who asks, as LMS Lite records it. */
export const LOGIN_LINK_SOURCE = 'IPP';
const TIMEOUT_MS = 10_000;
const LINK_MAX = 4000;

export type LinkFailure =
  /* 400: LMS Lite says the e-mail or password is missing. */
  | 'MISSING_DETAILS'
  /* 401: the e-mail or password is not right. */
  | 'INVALID_CREDENTIALS'
  /* 403: the staff account there is inactive. */
  | 'ACCOUNT_INACTIVE'
  /* 429: LMS Lite's own rate limit. */
  | 'RATE_LIMITED'
  /* No answer in time, no connection, or any other status (5xx). */
  | 'UNREACHABLE'
  /* A success without a link IPP may send the browser to. */
  | 'BAD_RESPONSE';

export type LinkOutcome =
  | { ok: true; url: string; expiresAt: string | null; expiresInSeconds: number | null }
  | { ok: false; reason: LinkFailure; status: number | null };

/*
 * Where the request goes: the application's address (no slash at its end) and the API's path, e.g.
 * https://lms.sarthi.coeptech.ac.in → https://lms.sarthi.coeptech.ac.in/api/auth/login-link. An address saved with the
 * path already at its end is used as it is, never with the path twice.
 */
export const loginLinkEndpoint = (applicationUrl: string) => {
  const base = applicationUrl.replace(/\/+$/, '');
  return base.toLowerCase().endsWith(LOGIN_LINK_PATH) ? base : `${base}${LOGIN_LINK_PATH}`;
};

const hostOf = (address: string): string | null => {
  try {
    return new URL(address).hostname;
  } catch {
    return null;
  }
};

/*
 * A link the browser may be sent to: an https:// address on the application's own host, with no user name or password in
 * it. Anything else in the answer (another site, javascript:, http://) is never followed.
 */
export function isLinkOf(applicationUrl: string, link: unknown): link is string {
  if (typeof link !== 'string' || !link || link.length > LINK_MAX || /\s/.test(link)) return false;
  try {
    const u = new URL(link);
    return u.protocol === 'https:' && u.hostname === hostOf(applicationUrl) && !u.username && !u.password;
  } catch {
    return false;
  }
}

const FAILURE_BY_STATUS: Readonly<Record<number, LinkFailure>> = {
  400: 'MISSING_DETAILS',
  401: 'INVALID_CREDENTIALS',
  403: 'ACCOUNT_INACTIVE',
  429: 'RATE_LIMITED',
};

/* Asks the application for a one-time sign-in link for these credentials. Never throws: every failure is an outcome. */
export async function requestLoginLink(applicationUrl: string, email: string, password: string): Promise<LinkOutcome> {
  let res: Response;
  try {
    res = await fetch(loginLinkEndpoint(applicationUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, password, source: LOGIN_LINK_SOURCE }),
      /* A redirect would send the password on to another address: refused. */
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn({ host: hostOf(applicationUrl), error: (err as Error)?.name }, 'login link: the application did not answer');
    return { ok: false, reason: 'UNREACHABLE', status: null };
  }
  const body = (await res.json().catch(() => null)) as {
    success?: unknown;
    data?: { url?: unknown; expiresAt?: unknown; expiresInSeconds?: unknown };
  } | null;
  if (res.ok) {
    const data = body?.data;
    if (body?.success === false || !isLinkOf(applicationUrl, data?.url)) {
      logger.warn({ host: hostOf(applicationUrl), status: res.status }, 'login link: the answer had no usable link');
      return { ok: false, reason: 'BAD_RESPONSE', status: res.status };
    }
    return {
      ok: true,
      url: data!.url as string,
      expiresAt: typeof data!.expiresAt === 'string' && data!.expiresAt.length <= 40 ? data!.expiresAt : null,
      expiresInSeconds:
        Number.isInteger(data!.expiresInSeconds) && (data!.expiresInSeconds as number) > 0 ? (data!.expiresInSeconds as number) : null,
    };
  }
  const reason = FAILURE_BY_STATUS[res.status] ?? 'UNREACHABLE';
  if (reason === 'UNREACHABLE') logger.warn({ host: hostOf(applicationUrl), status: res.status }, 'login link: the application failed');
  return { ok: false, reason, status: res.status };
}

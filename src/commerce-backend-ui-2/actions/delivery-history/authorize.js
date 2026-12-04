// Server-side authorisation for the delivery-history action.
//
// require-adobe-auth only proves the caller holds a valid IMS token for the org.
// It does not prove the caller may see this customer. So before reading history,
// ask Commerce for the customer *with the caller's own token*: Commerce applies
// that admin's role (and website scope), and we follow its answer.
// The response body is personal data and is discarded unread.

export class AuthorizationUnavailableError extends Error {
  /** @param {string} reason @param {unknown} [cause] */
  constructor(reason, cause) {
    super(`Customer access check unavailable: ${reason}`, { cause });
    this.name = 'AuthorizationUnavailableError';
    this.reason = reason;
  }
}

/** @param {unknown} value */
export function commerceBaseUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value.endsWith('/') ? value : `${value}/`);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

/** @param {unknown} headers */
export function bearerFrom(headers) {
  const value = /** @type {any} */ (headers)?.authorization;
  return typeof value === 'string' && /^Bearer \S+$/.test(value) ? value : null;
}

/**
 * @param {{ baseUrl: URL, authorization: string, customerId: string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<'allowed' | 'forbidden' | 'not_found'>}
 */
export async function checkCustomerAccess({ baseUrl, authorization, customerId, fetchImpl = fetch, timeoutMs = 5000 }) {
  const url = new URL(`V1/customers/${encodeURIComponent(customerId)}`, baseUrl);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new AuthorizationUnavailableError(/** @type {any} */ (error)?.name === 'TimeoutError' ? 'timeout' : 'network', error);
  }
  // Never read or log the body: on success it is the customer record.
  await response.body?.cancel().catch(() => {});
  if (response.status === 200) return 'allowed';
  if (response.status === 401 || response.status === 403) return 'forbidden';
  if (response.status === 404) return 'not_found';
  throw new AuthorizationUnavailableError(`status_${response.status}`);
}

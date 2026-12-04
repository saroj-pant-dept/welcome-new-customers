import { getConfigurationByKey, byCodeAndLevel } from '@adobe/aio-commerce-lib-config';

export const DEFAULT_BASE_URL = 'https://aisenseapi.com/services/v1/webhook_capture';
const CONFIG_KEY = 'aisense_webhook_capture_base_url';
const TRANSIENT = new Set([502, 503, 504]);

function validUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export async function resolveBaseUrl(readKey = getConfigurationByKey) {
  // A failed configuration read is not an unset field: allow the action to fail and be diagnosed.
  const result = await readKey(CONFIG_KEY, byCodeAndLevel('global', 'global'));
  return validUrl(result?.config?.value) ? result.config.value : DEFAULT_BASE_URL;
}

export class CaptureError extends Error {
  constructor(operation, cause) {
    super(`AISense ${operation} failed`, { cause });
    this.name = 'CaptureError';
    this.operation = operation;
  }
}

async function post(url, body, { fetchImpl, sleep, logger, ref, captureId, operation }) {
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        const error = new Error('HTTP error');
        error.status = response.status;
        throw error;
      }
      return response;
    } catch (error) {
      // AbortSignal.timeout throws a DOMException named TimeoutError with numeric code 23, so check name and code separately.
      const transient = TRANSIENT.has(error?.status) || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT';
      logger.error({ operation, ref, captureId, attempt, errorType: error?.name || 'Error', status: error?.status });
      if (!transient || attempt === 2) throw new CaptureError(operation, error);
      await sleep(100 * (2 ** attempt));
    }
  }
}

export async function sendWelcome({ email, created_at, ref, baseUrl, fetchImpl = fetch, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)), logger = console }) {
  let captureId;
  try {
    const captureResponse = await post(baseUrl, '', { fetchImpl, sleep, logger, ref, operation: 'create_capture' });
    let session;
    try {
      session = await captureResponse.json();
    } catch (error) {
      throw new CaptureError('parse_capture', error);
    }
    captureId = session?.capture_id;
    if ((typeof captureId !== 'string' && typeof captureId !== 'number') || !String(captureId) || !validUrl(session?.update_url)) {
      throw new CaptureError('validate_capture', new Error('Invalid session'));
    }
    await post(session.update_url, JSON.stringify({ email, created_at }), { fetchImpl, sleep, logger, ref, captureId, operation: 'send_welcome' });
    return captureId;
  } catch (error) {
    logger.error({ operation: error?.operation || 'send_welcome', ref, captureId, errorType: error?.name || 'Error' });
    throw error;
  }
}

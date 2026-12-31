import { StorageError, type StorageErrorCode } from '../StorageProvider'
import type { TokenProvider } from './CloudStorage'

/**
 * `fetch` authentifié commun aux trois clouds : pose le jeton, traduit les
 * statuts HTTP en `StorageError` pour que l’interface réagisse sans connaître
 * le service.
 */
export async function cloudFetch(
  token: TokenProvider,
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit & { path?: string } = {},
): Promise<Response> {
  const { path = '', headers, ...rest } = init
  const response = await fetchFn(url, {
    ...rest,
    headers: { ...(headers as Record<string, string>), Authorization: `Bearer ${await token()}` },
  })
  if (response.ok) return response
  throw await storageErrorFromResponse(response, path)
}

export async function storageErrorFromResponse(response: Response, path: string): Promise<StorageError> {
  const text = await response.text().catch(() => '')
  // Google répond aussi 403 pour un quota ou un débit dépassé : se reconnecter n’y changerait rien.
  const limited = response.status === 403 && /rateLimitExceeded|quotaExceeded/i.test(text)
  const denied = response.status === 401 || (response.status === 403 && !limited)
  const code: StorageErrorCode = response.status === 404 ? 'not-found' : denied ? 'permission-denied' : 'unknown'
  const reason = serviceReason(text)
  const message =
    code === 'not-found'
      ? `Introuvable : « ${path} ».`
      : code === 'permission-denied'
        ? `Accès refusé par le service (${response.status})${reason}`
        : `Le service a répondu ${response.status}${reason}`
  return new StorageError(code, path, message, { cause: text })
}

/** La raison donnée par le service (Google et Microsoft : `error.message`), pour les détails techniques. */
function serviceReason(text: string): string {
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message
    return typeof message === 'string' && message ? ` : ${message}` : '.'
  } catch {
    return '.'
  }
}

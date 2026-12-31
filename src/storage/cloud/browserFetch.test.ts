import { afterEach, expect, it, vi } from 'vitest'
import { OAuthClient } from './oauth'
import { DropboxStorage } from './DropboxStorage'
import { GoogleDriveStorage } from './GoogleDriveStorage'
import { OneDriveStorage } from './OneDriveStorage'

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['OAuthClient', () => new OAuthClient({ kind: 'dropbox', clientId: 'id', authorizeUrl: '', scope: '', responseType: 'code' }, { store: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, redirectUri: '' })],
  ['DropboxStorage', () => new DropboxStorage('', async () => 't')],
  ['GoogleDriveStorage', () => new GoogleDriveStorage('', async () => 't')],
  ['OneDriveStorage', () => new OneDriveStorage('', async () => 't')],
])('%s appelle le fetch du navigateur sans le détacher de window', async (_name, create) => {
  // Comme dans un navigateur : refuse tout autre `this` que l’objet global.
  vi.stubGlobal('fetch', async function (this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
    return new Response('ok')
  })
  const client = create() as unknown as { fetchFn: typeof fetch }
  await expect(client.fetchFn('https://service.example')).resolves.toBeInstanceOf(Response)
})

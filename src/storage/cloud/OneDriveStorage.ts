import { browserFetch } from './browserFetch'
import { joinPath, normalizePath, parentPath, pathSegments } from '@/lib/storagePath'
import { StorageError, type ListOptions, type StorageEntry } from '../StorageProvider'
import { cloudFetch } from './cloudFetch'
import type { CloudAccount, CloudQuota, CloudStorage, TokenProvider } from './CloudStorage'

const GRAPH = 'https://graph.microsoft.com/v1.0'
/** Dossier d’application (`Apps/MJScreen/`), seul endroit du OneDrive que MJScreen voit. */
const ROOT = `${GRAPH}/me/drive/special/approot`
const SELECT = '$select=name,size,lastModifiedDateTime,folder,file'
/** Au-delà, Graph exige une session d’envoi par morceaux (multiples de 320 Kio). */
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024
const CHUNK = 320 * 1024 * 30

interface DriveItem {
  name: string
  size?: number
  lastModifiedDateTime?: string
  folder?: object
  file?: object
}

/** OneDrive via Microsoft Graph, dans le dossier d’application. Les chemins y sont relatifs. */
export class OneDriveStorage implements CloudStorage {
  readonly kind = 'onedrive'
  readonly label: string
  private readonly token: TokenProvider
  private readonly fetchFn: typeof fetch
  /** Dossiers dont on sait qu’ils existent, pour ne pas les recréer à chaque envoi. */
  private readonly knownFolders = new Set<string>([''])

  constructor(label: string, token: TokenProvider, fetchFn: typeof fetch = browserFetch) {
    this.label = label
    this.token = token
    this.fetchFn = fetchFn
  }

  async list(path: string, { recursive = false }: ListOptions = {}): Promise<StorageEntry[]> {
    const dir = normalizePath(path)
    const entries: StorageEntry[] = []
    const queue = [dir]
    while (queue.length) {
      const parent = queue.shift()!
      let url: string | undefined = `${itemUrl(parent)}/children?${SELECT}`
      while (url) {
        const page = (await (await cloudFetch(this.token, this.fetchFn, url, { path: parent })).json()) as {
          value: DriveItem[]
          '@odata.nextLink'?: string
        }
        for (const item of page.value) {
          const entry = toEntry(joinPath(parent, item.name), item)
          entries.push(entry)
          if (entry.kind === 'directory') {
            this.knownFolders.add(entry.path)
            if (recursive) queue.push(entry.path)
          }
        }
        url = page['@odata.nextLink']
      }
    }
    return entries
  }

  async stat(path: string): Promise<StorageEntry | null> {
    const normalized = normalizePath(path)
    if (normalized === '') return { path: '', name: this.label, kind: 'directory' }
    try {
      const response = await cloudFetch(this.token, this.fetchFn, `${itemUrl(normalized)}?${SELECT}`, { path: normalized })
      return toEntry(normalized, (await response.json()) as DriveItem)
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not-found') return null
      throw error
    }
  }

  async read(path: string): Promise<Blob> {
    const normalized = normalizePath(path)
    // Pas de `/content` : il redirige vers un autre domaine, ce que Microsoft exclut depuis une page web
    // avec jeton. L’élément donne une adresse de téléchargement temporaire, qui s’ouvre sans jeton.
    const item = await cloudFetch(this.token, this.fetchFn, itemUrl(normalized), { path: normalized })
    const url = ((await item.json()) as { '@microsoft.graph.downloadUrl'?: string })['@microsoft.graph.downloadUrl']
    if (!url) throw new StorageError('type-mismatch', normalized, `« ${normalized} » n’est pas un fichier téléchargeable.`)
    const response = await this.fetchFn(url)
    if (!response.ok) throw new StorageError('unknown', normalized, `Téléchargement refusé par OneDrive (${response.status}).`)
    return response.blob()
  }

  async readStream(path: string): Promise<ReadableStream<Uint8Array>> {
    return (await this.read(path)).stream()
  }

  async write(path: string, data: Blob | string): Promise<void> {
    const normalized = normalizePath(path)
    const blob = typeof data === 'string' ? new Blob([data]) : data
    const refused = await this.ensureFolder(parentPath(normalized))
    if (blob.size <= SIMPLE_UPLOAD_LIMIT) {
      await this.upload(
        `${itemUrl(normalized)}/content`,
        { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob, path: normalized },
        refused,
      )
      return
    }
    const session = await this.upload(
      `${itemUrl(normalized)}/createUploadSession`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
        path: normalized,
      },
      refused,
    )
    const { uploadUrl } = (await session.json()) as { uploadUrl: string }
    for (let start = 0; start < blob.size; start += CHUNK) {
      const end = Math.min(start + CHUNK, blob.size)
      // L’URL de session porte sa propre autorisation : pas de jeton ici.
      const response = await this.fetchFn(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${blob.size}` },
        body: blob.slice(start, end),
      })
      if (!response.ok) throw new StorageError('unknown', normalized, `Envoi refusé par OneDrive (${response.status}).`)
    }
  }

  async delete(path: string): Promise<void> {
    const normalized = normalizePath(path)
    const entry = await this.stat(normalized)
    if (!entry) throw new StorageError('not-found', normalized, `Fichier introuvable : « ${normalized} ».`)
    if (entry.kind !== 'file') throw new StorageError('type-mismatch', normalized, `« ${normalized} » est un dossier.`)
    await cloudFetch(this.token, this.fetchFn, itemUrl(normalized), { method: 'DELETE', path: normalized })
  }

  async account(): Promise<CloudAccount> {
    const response = await cloudFetch(this.token, this.fetchFn, `${GRAPH}/me?$select=id,displayName,mail,userPrincipalName`)
    const me = (await response.json()) as { id: string; displayName: string; mail?: string; userPrincipalName?: string }
    return { id: me.id, label: me.mail || me.userPrincipalName || me.displayName }
  }

  async quota(): Promise<CloudQuota> {
    const response = await cloudFetch(this.token, this.fetchFn, `${GRAPH}/me/drive?$select=quota`)
    const { quota } = (await response.json()) as { quota: { used: number; total?: number } }
    return { used: quota.used, total: quota.total }
  }

  /**
   * Crée les dossiers manquants, un à un. Retourne la raison si OneDrive refuse, sans lever :
   * l’envoi par chemin complet peut créer lui-même les dossiers, on lui laisse sa chance.
   */
  private async ensureFolder(path: string): Promise<StorageError | null> {
    if (this.knownFolders.has(path)) return null
    const parent = parentPath(path)
    const refused = await this.ensureFolder(parent)
    if (refused) return refused
    try {
      if (!(await this.stat(path))) {
        // Par l’identifiant du parent, la forme documentée : OneDrive peut refuser `approot/children` (400).
        const item = await cloudFetch(this.token, this.fetchFn, itemUrl(parent), { path: parent })
        const { id } = (await item.json()) as { id: string }
        await cloudFetch(this.token, this.fetchFn, `${GRAPH}/me/drive/items/${encodeURIComponent(id)}/children`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: pathSegments(path).pop()!, folder: {} }),
          path,
        })
      }
    } catch (error) {
      if (!(error instanceof StorageError) || error.code === 'permission-denied') throw error
      return error
    }
    this.knownFolders.add(path)
    return null
  }

  /** Lance l’envoi ; en cas d’échec, l’erreur dit aussi pourquoi le dossier n’a pas pu être créé. */
  private async upload(url: string, init: RequestInit & { path: string }, refused: StorageError | null): Promise<Response> {
    try {
      return await cloudFetch(this.token, this.fetchFn, url, init)
    } catch (error) {
      if (!refused || !(error instanceof StorageError)) throw error
      throw new StorageError(error.code, error.path, `${error.message} Création du dossier : ${refused.message}`, { cause: error })
    }
  }
}

/** Adresse d’un élément par son chemin : `approot` pour la racine, `approot:/a/b:` sinon. */
function itemUrl(path: string): string {
  return path === '' ? ROOT : `${ROOT}:/${path.split('/').map(encodeURIComponent).join('/')}:`
}

function toEntry(path: string, item: DriveItem): StorageEntry {
  if (item.folder) return { path, name: item.name, kind: 'directory' }
  return {
    path,
    name: item.name,
    kind: 'file',
    size: item.size,
    lastModified: item.lastModifiedDateTime ? Date.parse(item.lastModifiedDateTime) : undefined,
  }
}

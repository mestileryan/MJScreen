import { sha256Hex } from '@/lib/fileHash'
import { joinPath } from '@/lib/storagePath'
import type LibraryProject from '@/models/LibraryProject'
import { PROJECT_SCHEMA_VERSION, type ProjectFileRef } from '@/models/LibraryProject'
import type { IndexedTrack } from '@/models/TracksLibraryIndex'
import { parseDocument, serializeDocument } from '@/schemas/documentSchema'
import { libraryProjectSchema } from '@/schemas/libraryProjectSchema'
import { withoutUndefined } from '@/schemas/validation'
import { isStorageError, readText, type StorageProvider } from '@/storage/StorageProvider'
import { mediaExtension, sanitizeName } from './ImportExportService'
import type { FoundFile, JukeboxContent } from './JukeboxContent'
import { LIBRARY_IMAGES_DIR, LIBRARY_PROJECTS_DIR } from './TracksLibraryFiles'
import { copyTrackFile, openTracksLibrary, refreshTracksLibrary, saveTracksLibraryIndex, type TracksLibrary } from './TracksLibraryService'

/** Erreur dont le message s'adresse directement à l'utilisateur. */
export class ProjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectError'
  }
}

/** Le projet a été enregistré ailleurs depuis qu'on l'a ouvert ou enregistré ici. */
export class ProjectConflictError extends Error {
  readonly current: LibraryProject

  constructor(current: LibraryProject) {
    super(`Le projet « ${current.name} » a changé depuis.`)
    this.name = 'ProjectConflictError'
    this.current = current
  }
}

export interface ProjectProgress {
  step: 'send' | 'fetch'
  done: number
  total: number
}

const projectPath = (id: string) => joinPath(LIBRARY_PROJECTS_DIR, `${id}.json`)

/** Projets d'une source, le plus récent d'abord. `unreadable` compte les fichiers abîmés ou trop récents. */
export async function listProjects(storage: StorageProvider): Promise<{ projects: LibraryProject[]; unreadable: number }> {
  const entries = (await listOrEmpty(storage, LIBRARY_PROJECTS_DIR)).filter(e => e.kind === 'file' && e.path.endsWith('.json'))
  const results = await Promise.all(entries.map(async e => parseDocument(libraryProjectSchema, await readText(storage, e.path))))
  const projects = results.flatMap(r => (r.status === 'ok' ? [r.value] : []))
  return {
    projects: projects.sort((a, b) => b.savedAt.localeCompare(a.savedAt)),
    unreadable: results.length - projects.length,
  }
}

export interface SaveProjectOptions {
  storage: StorageProvider
  jukebox: JukeboxContent
  name: string
  /** Projet à mettre à jour ; absent pour en créer un. */
  id?: string
  /** Révisions connues ici. Si celle de la source n'en est pas, `ProjectConflictError` plutôt que d'écraser. */
  knownRevisions?: (string | undefined)[]
  /** Écrase même si le projet a changé ailleurs. */
  overwrite?: boolean
  /** Durée et métadonnées lues avant l'envoi, pour ne pas retélécharger la piste ensuite. */
  describeTrack?: (blob: Blob) => Promise<Pick<IndexedTrack, 'duration' | 'meta'>>
  /** N'envoie que ce qui diffère de la version précédente, sans revérifier que ses pistes sont toujours là. */
  incremental?: boolean
  /** La source va être parcourue et son index peut-être réécrit. */
  onLibraryChange?: () => void
  /** Juste avant d'écrire le projet : révision remplacée, révision écrite. */
  onBeforeWrite?: (previous: string | undefined, next: string) => void
  onProgress?: (progress: ProjectProgress) => void
  now?: Date
}

export interface SaveProjectResult {
  project: LibraryProject
  /** Pistes envoyées, et pistes que la source avait déjà. */
  sent: number
  reused: number
}

/**
 * Enregistre le jukebox dans une source : les pistes qu'elle n'a pas y sont copiées,
 * les autres sont réutilisées, et le projet ne garde que des renvois. Le fichier du
 * projet est écrit en dernier : il ne désigne jamais un fichier qui n'est pas arrivé.
 */
export async function saveProject(options: SaveProjectOptions): Promise<SaveProjectResult> {
  const { storage, jukebox, name, overwrite = false, onProgress, now = new Date() } = options
  const checkUnchanged = async () => (options.id && !overwrite ? readUnchanged(storage, options.id, options.knownRevisions ?? []) : null)
  const previous = await checkUnchanged()
  // Ce que la version précédente désigne est supposé toujours là : c'est ce qui rend l'envoi léger.
  const trusted = options.incremental ? previous : null

  const paths = new Map(trusted?.tracks.map(t => [t.hash, t.path]))
  const distinct = [...new Map(jukebox.tracks.map(t => [t.hash, t])).values()]
  const unknownTracks = distinct.filter(t => !paths.has(t.hash))

  const trustedImages = new Set(trusted?.images.map(i => i.hash))
  let newImages = [...new Map(jukebox.images.map(i => [i.hash, i])).values()].filter(i => !trustedImages.has(i.hash))
  if (newImages.length > 0) {
    const present = new Set((await listOrEmpty(storage, LIBRARY_IMAGES_DIR)).map(e => e.path))
    newImages = newImages.filter(image => !present.has(imagePath(image)))
  }

  const sent = await sendTracks(options, unknownTracks, paths, newImages.length, now)
  for (const [i, image] of newImages.entries()) {
    onProgress?.({ step: 'send', done: sent + i, total: sent + newImages.length })
    await storage.write(imagePath(image), image.blob)
  }

  const draft: LibraryProject = {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: options.id ?? crypto.randomUUID(),
    name,
    revision: crypto.randomUUID(),
    savedAt: now.toISOString(),
    playlists: jukebox.playlists,
    tracks: jukebox.tracks.map(track => withoutUndefined({ ...track, blob: undefined, peaks: undefined, path: paths.get(track.hash)! })),
    images: jukebox.images.map(image => withoutUndefined({ ...image, blob: undefined, path: imagePath(image) })),
  }
  // Un projet qu'on ne saurait pas relire ne doit pas en remplacer un bon.
  const check = parseDocument(libraryProjectSchema, serializeDocument(draft))
  if (check.status !== 'ok') throw new Error(check.status === 'invalid' ? check.reason : 'version inattendue')
  const project = check.value
  const result = { sent, reused: distinct.length - sent }
  if (trusted && sameContent(trusted, project)) return { ...result, project: trusted }

  // L'envoi a pu être long : on revérifie juste avant d'écraser.
  if (sent + newImages.length > 0) await checkUnchanged()
  options.onBeforeWrite?.(previous?.revision, project.revision)
  await storage.write(projectPath(project.id), serializeDocument(project))
  return { ...result, project }
}

/** Copie dans la source les pistes qu'elle n'a pas, et complète `paths`. Retourne le nombre de pistes envoyées. */
async function sendTracks(
  { storage, onProgress, describeTrack, onLibraryChange }: SaveProjectOptions,
  tracks: JukeboxContent['tracks'],
  paths: Map<string, string>,
  imageCount: number,
  now: Date,
): Promise<number> {
  if (tracks.length === 0) return 0
  onLibraryChange?.()
  const { library, present } = await openFresh(storage)
  const content = new SourceContent(storage, present)
  const added: IndexedTrack[] = []
  // Appelé même après un échec : ce qui est déjà arrivé ne sera pas renvoyé la fois suivante.
  const saveIndex = async () => {
    if (added.length === 0 && content.learned.size === 0) return
    const known = library.index.tracks.map(t => ({ ...t, hash: content.learned.get(t.id) ?? t.hash }))
    await saveTracksLibraryIndex(library, { ...library.index, tracks: [...known, ...added] })
  }

  try {
    const toSend: typeof tracks = []
    for (const track of tracks) {
      const [existing] = await content.find(track)
      if (existing) paths.set(track.hash, existing.path)
      else toSend.push(track)
    }
    for (const [i, track] of toSend.entries()) {
      onProgress?.({ step: 'send', done: i, total: toSend.length + imageCount })
      const file = new File([track.blob], `${sanitizeName(track.name, 'Piste')}${mediaExtension(track)}`, { type: track.type })
      const details = await describeTrack?.(track.blob)
      const indexed = await copyTrackFile(library, file, now)
      // L'empreinte est posée tout de suite : une copie faite pour un projet n'est pas un « doublon » à signaler.
      added.push({ ...indexed, ...details, name: track.name || indexed.name, hash: track.hash })
      paths.set(track.hash, indexed.path)
    }
  } catch (error) {
    await saveIndex().catch(() => undefined)
    throw error
  }
  await saveIndex()
  return added.length
}

function sameContent(a: LibraryProject, b: LibraryProject): boolean {
  const content = (p: LibraryProject) => JSON.stringify([p.name, p.playlists, p.tracks, p.images])
  return content(a) === content(b)
}

export interface FetchProjectOptions {
  storage: StorageProvider
  project: LibraryProject
  /** Contenus déjà dans le navigateur, par empreinte : rien à télécharger pour eux. */
  local: ReadonlyMap<string, Blob>
  /** Autres sources ouvertes, où chercher une piste disparue de celle du projet. */
  others?: { storage: StorageProvider; tracks: IndexedTrack[] }[]
  onProgress?: (progress: ProjectProgress) => void
}

export interface FetchProjectResult {
  files: Map<string, FoundFile>
  /** Noms des pistes et images introuvables partout. */
  missing: string[]
}

/** Téléchargements menés de front. */
const PARALLEL_FETCHES = 3

/**
 * Réunit tout le contenu d'un projet sans rien changer au jukebox. Une panne du réseau
 * interrompt l'ouverture ; seul un fichier réellement absent partout compte comme manquant.
 */
export async function fetchProject({ storage, project, local, others = [], onProgress }: FetchProjectOptions): Promise<FetchProjectResult> {
  const files = new Map<string, FoundFile>()
  const wanted: { ref: ProjectFileRef; audio: boolean }[] = []
  for (const [items, audio] of [[project.tracks, true], [project.images, false]] as const) {
    for (const ref of new Map(items.map(item => [item.hash, item])).values()) {
      const blob = local.get(ref.hash)
      if (blob) files.set(ref.hash, { blob, hash: ref.hash })
      else wanted.push({ ref, audio })
    }
  }

  if (wanted.length > 0) {
    const content = new SourceContent(storage, wanted.some(w => w.audio) ? (await openFresh(storage)).present : [])
    const elsewhere = others.map(other => new SourceContent(other.storage, other.tracks))
    let done = 0
    onProgress?.({ step: 'fetch', done, total: wanted.length })
    const queue = [...wanted]
    let failed = false
    const worker = async () => {
      for (let next = queue.shift(); next && !failed; next = queue.shift()) {
        try {
          const found = next.audio ? await findTrack(next.ref, content, elsewhere) : await readImage(storage, next.ref)
          if (found) files.set(next.ref.hash, found)
        } catch (error) {
          failed = true
          throw error
        }
        onProgress?.({ step: 'fetch', done: ++done, total: wanted.length })
      }
    }
    await Promise.all(Array.from({ length: PARALLEL_FETCHES }, worker))
  }

  const missing = [...project.tracks, ...project.images].filter(item => !files.has(item.hash)).map(item => item.name)
  return { files, missing }
}

async function findTrack(ref: ProjectFileRef, content: SourceContent, elsewhere: SourceContent[]): Promise<FoundFile | null> {
  for (const track of await content.find(ref)) {
    const found = await content.read(track.path)
    if (found?.hash === ref.hash) return found
  }
  for (const other of elsewhere) {
    // Une autre source en panne ne doit pas empêcher d'ouvrir le projet : ce n'est qu'un secours.
    try {
      for (const track of await other.find(ref)) {
        const found = await other.read(track.path)
        if (found?.hash === ref.hash) return found
      }
    } catch {
      continue
    }
  }
  // Même emplacement, autre contenu : le fichier a été remplacé, on prend le nouveau.
  return content.read(ref.path)
}

async function readImage(storage: StorageProvider, ref: ProjectFileRef): Promise<FoundFile | null> {
  const blob = await readOrNull(storage, ref.path)
  return blob && { blob, hash: ref.hash }
}

/** Les pistes d'une source, cherchées par leur contenu. */
class SourceContent {
  /** Empreintes calculées ici pour des pistes qui n'en avaient pas encore, par identifiant. */
  readonly learned = new Map<string, string>()

  constructor(
    private readonly storage: StorageProvider,
    private readonly tracks: IndexedTrack[],
  ) {}

  /**
   * Pistes au contenu demandé. L'empreinte est calculée en arrière-plan par la
   * bibliothèque : si elle manque encore, seules les pistes de même taille sont lues.
   */
  async find({ hash, size }: Pick<ProjectFileRef, 'hash' | 'size'>): Promise<IndexedTrack[]> {
    const known = this.tracks.filter(t => (t.hash ?? this.learned.get(t.id)) === hash)
    if (known.length > 0) return known
    for (const track of this.tracks) {
      if (track.hash || this.learned.has(track.id) || track.size !== size) continue
      const found = await this.read(track.path)
      if (!found) continue
      this.learned.set(track.id, found.hash)
      if (found.hash === hash) return [track]
    }
    return []
  }

  async read(path: string): Promise<FoundFile | null> {
    const blob = await readOrNull(this.storage, path)
    return blob && { blob, hash: await sha256Hex(blob) }
  }
}

/** État réel de la source, relu à l'instant : elle a pu changer depuis un autre poste. */
async function openFresh(storage: StorageProvider): Promise<{ library: TracksLibrary; present: IndexedTrack[] }> {
  const outcome = await openTracksLibrary(storage)
  if (outcome.status !== 'ready') throw new ProjectError('Cette source n’est pas prête. Ouvrez-la d’abord dans la page Bibliothèque.')
  const { library, report } = await refreshTracksLibrary(outcome.library)
  const missing = new Set(report.missing.map(t => t.id))
  return { library, present: library.index.tracks.filter(t => !missing.has(t.id)) }
}

/** Un projet de la source, `null` s'il n'y est pas. */
export async function readProject(storage: StorageProvider, id: string): Promise<LibraryProject | null> {
  const blob = await readOrNull(storage, projectPath(id))
  if (!blob) return null
  const result = parseDocument(libraryProjectSchema, await blob.text())
  if (result.status === 'too-new') {
    throw new ProjectError('Ce projet a été enregistré par une version plus récente de MJScreen. Rechargez la page pour mettre l’application à jour.')
  }
  if (result.status === 'invalid') throw new ProjectError('Le fichier de ce projet est illisible : il ne sera pas remplacé.')
  return result.value
}

/** Un projet supprimé entre-temps ne bloque pas : l'enregistrer le recrée. */
async function readUnchanged(storage: StorageProvider, id: string, known: (string | undefined)[]): Promise<LibraryProject | null> {
  const project = await readProject(storage, id)
  if (project && !known.includes(project.revision)) throw new ProjectConflictError(project)
  return project
}

function imagePath(image: Pick<ProjectFileRef, 'hash' | 'type'>): string {
  return joinPath(LIBRARY_IMAGES_DIR, `${image.hash}${mediaExtension(image)}`)
}

async function listOrEmpty(storage: StorageProvider, path: string) {
  try {
    return await storage.list(path)
  } catch (error) {
    if (isStorageError(error, 'not-found')) return []
    throw error
  }
}

async function readOrNull(storage: StorageProvider, path: string): Promise<Blob | null> {
  try {
    return await storage.read(path)
  } catch (error) {
    if (isStorageError(error, 'not-found')) return null
    throw error
  }
}

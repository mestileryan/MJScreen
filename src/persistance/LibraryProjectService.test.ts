import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '@/lib/fileHash'
import { createFileTrack } from '@/models/FileTrack'
import { createGalleryImage } from '@/models/GalleryImage'
import { createPlaylist } from '@/models/Playlist'
import { DEFAULT_EFFECTS } from '@/models/TrackEffects'
import { MemoryStorageProvider } from '@/storage/MemoryStorageProvider'
import { clearLibrary } from './ImportExportService'
import { DB_AddImage, DB_GetImages } from './ImageService'
import { readJukebox, replaceJukebox } from './JukeboxContent'
import { fetchProject, listProjects, ProjectConflictError, saveProject } from './LibraryProjectService'
import { DB_AddPlaylist, DB_GetPlaylists } from './PlaylistService'
import { trackLibraryDB } from './TrackPersistance'
import { initTracksLibrary, openTracksLibrary } from './TracksLibraryService'
import { DB_AddTrack, DB_DuplicateTrack, DB_GetTracks } from './TrackService'

const mp3 = (content: string) => new File([content], 'x.mp3', { type: 'audio/mpeg' })
const NONE = new Map<string, Blob>()

class FailingStorage extends MemoryStorageProvider {
  failOn: string | null = null
  reads: string[] = []
  async write(path: string, data: Blob | string) {
    if (this.failOn && path.includes(this.failOn)) throw new Error('réseau coupé')
    return super.write(path, data)
  }
  async read(path: string) {
    this.reads.push(path)
    if (this.failOn && path.includes(this.failOn)) throw new Error('réseau coupé')
    return super.read(path)
  }
}

async function source(files: Record<string, string | Blob> = {}) {
  const storage = new FailingStorage('Source', files)
  await initTracksLibrary(storage)
  return storage
}

async function indexOf(storage: MemoryStorageProvider) {
  const outcome = await openTracksLibrary(storage)
  if (outcome.status !== 'ready') throw new Error(outcome.status)
  return outcome.library.index.tracks
}

const audioPaths = (storage: MemoryStorageProvider) => storage.paths().filter(p => !p.startsWith('.mjlib/'))

/** Deux playlists, une piste réglée et son doublon, une autre piste, une image. */
async function fillJukebox() {
  const combat = await DB_AddPlaylist({ ...createPlaylist('Combat', 0), mode: 'classique', fadeIn: 2, width: 400 })
  const calme = await DB_AddPlaylist(createPlaylist('Calme', 1))
  const id = await DB_AddTrack({
    ...createFileTrack(mp3('dragon'), 'Dragon : final'),
    playlistId: combat,
    initialVolume: 0.3,
    loop: true,
    iconName: 'dragon',
    effects: { ...DEFAULT_EFFECTS, fadeOut: 0, pan: -1 },
  })
  await DB_DuplicateTrack(id, calme, 0)
  await DB_AddTrack({ ...createFileTrack(mp3('pluie'), 'Pluie'), playlistId: calme, order: 1 })
  await DB_AddImage({ ...createGalleryImage(new File(['carte'], 'c.png', { type: 'image/png' }), 'Carte'), playlistId: calme, order: 2 })
}

/** Le jukebox tel que l'utilisateur le voit, sans identifiants. */
async function visible() {
  const playlists = await DB_GetPlaylists()
  const nameOf = (id?: number) => playlists.find(p => p.id === id)?.name
  const tracks = await Promise.all(
    (await DB_GetTracks()).map(async ({ name, playlistId, initialVolume, loop, iconName, effects, order, file }) => ({
      name, playlist: nameOf(playlistId), initialVolume, loop, iconName, effects, order, type: file.type, content: await file.text(),
    })),
  )
  const images = await Promise.all(
    (await DB_GetImages()).map(async ({ name, playlistId, order, file }) => ({ name, playlist: nameOf(playlistId), order, type: file.type, content: await file.text() })),
  )
  return { playlists: playlists.map(p => ({ ...p, id: undefined })), tracks, images }
}

const save = async (storage: MemoryStorageProvider, options: Partial<Parameters<typeof saveProject>[0]> = {}) =>
  saveProject({ storage, jukebox: await readJukebox(), name: 'Ravenloft', ...options })

beforeEach(clearLibrary)

describe('enregistrer puis ouvrir un projet', () => {
  it('restitue le jukebox à l’identique sur un autre poste', async () => {
    await fillJukebox()
    const before = await visible()
    const storage = await source()
    const { sent, reused } = await save(storage)
    expect([sent, reused]).toEqual([2, 0])

    await clearLibrary()
    const [project] = (await listProjects(storage)).projects
    const { files, missing } = await fetchProject({ storage, project, local: NONE })
    expect(missing).toEqual([])
    await replaceJukebox(project, files)
    expect(await visible()).toEqual(before)
    // Le doublon partage toujours son fichier.
    expect(await trackLibraryDB().blobs.count()).toBe(1)
  })

  it('copie les pistes sous leur nom, avec leur empreinte et sans étiquette', async () => {
    await fillJukebox()
    const storage = await source()
    await save(storage)
    expect(audioPaths(storage)).toEqual(['pistes/Dragon - final.mp3', 'pistes/Pluie.mp3'])
    expect(await indexOf(storage)).toMatchObject([
      { name: 'Dragon : final', tags: [], hash: await sha256Hex(new Blob(['dragon'])) },
      { name: 'Pluie', tags: [] },
    ])
  })

  it('réutilise une piste déjà là, même renommée et sans empreinte calculée', async () => {
    await fillJukebox()
    const storage = await source({ 'ambiances/averse.mp3': 'pluie', 'autre.mp3': 'xxxxx' })
    const { sent, reused, project } = await save(storage)
    expect([sent, reused]).toEqual([1, 1])
    expect(project.tracks.find(t => t.name === 'Pluie')?.path).toBe('ambiances/averse.mp3')
  })

  it('n’envoie rien au deuxième enregistrement, et garde le même projet', async () => {
    await fillJukebox()
    const storage = await source()
    const first = await save(storage)
    const second = await save(storage, { id: first.project.id, knownRevisions: [first.project.revision], name: 'Strahd' })
    expect(second.sent).toBe(0)
    expect((await listProjects(storage)).projects.map(p => p.name)).toEqual(['Strahd'])
    expect(audioPaths(storage)).toHaveLength(2)
  })
})

describe('enregistrement contrarié', () => {
  it('refuse d’écraser un projet modifié ailleurs, sauf si on le demande', async () => {
    await fillJukebox()
    const storage = await source()
    const { project } = await save(storage)
    const elsewhere = await save(storage, { id: project.id, knownRevisions: [project.revision], name: 'Ailleurs' })
    const mine = { id: project.id, knownRevisions: [project.revision], name: 'Ici' }
    await expect(save(storage, mine)).rejects.toBeInstanceOf(ProjectConflictError)
    expect((await listProjects(storage)).projects[0].revision).toBe(elsewhere.project.revision)
    await save(storage, { ...mine, overwrite: true })
    expect((await listProjects(storage)).projects.map(p => p.name)).toEqual(['Ici'])
  })

  it('après une coupure, ne crée pas de projet et ne renvoie pas ce qui est arrivé', async () => {
    await fillJukebox()
    const storage = await source()
    storage.failOn = 'Pluie'
    await expect(save(storage)).rejects.toThrow('réseau coupé')
    expect((await listProjects(storage)).projects).toEqual([])
    storage.failOn = null
    expect(await save(storage)).toMatchObject({ sent: 1, reused: 1 })
    expect(audioPaths(storage)).toHaveLength(2)
  })
})

describe('ouverture contrariée', () => {
  const saved = async () => {
    await fillJukebox()
    const storage = await source()
    const { project } = await save(storage)
    storage.reads = []
    return { storage, project }
  }

  it('ne télécharge pas ce que le navigateur a déjà', async () => {
    const { storage, project } = await saved()
    const { tracks, images } = await readJukebox()
    await fetchProject({ storage, project, local: new Map([...tracks, ...images].map(t => [t.hash, t.blob])) })
    expect(storage.reads).toEqual([])
  })

  it('retrouve une piste déplacée dans la source', async () => {
    const { storage, project } = await saved()
    await storage.write('rangé/pluie.mp3', 'pluie')
    await storage.delete('pistes/Pluie.mp3')
    expect((await fetchProject({ storage, project, local: NONE })).missing).toEqual([])
  })

  it('cherche une piste disparue dans les autres sources, sinon la signale', async () => {
    const { storage, project } = await saved()
    await storage.delete('pistes/Pluie.mp3')
    expect((await fetchProject({ storage, project, local: NONE })).missing).toEqual(['Pluie'])

    const other = await source({ 'sauvegarde.mp3': 'pluie' })
    await save(other) // indexe `sauvegarde.mp3`
    const down = new FailingStorage('Panne')
    down.failOn = 'x'
    const others = [
      { storage: down, tracks: [{ id: 'x', path: 'x.mp3', name: 'x', tags: [], size: 5, addedAt: '' }] },
      { storage: other, tracks: await indexOf(other) },
    ]
    const { missing, files } = await fetchProject({ storage, project, local: NONE, others })
    expect(missing).toEqual([])
    expect(files.size).toBe(3)
  })

  it('prend le nouveau contenu d’un fichier remplacé sur place', async () => {
    const { storage, project } = await saved()
    await storage.write('pistes/Pluie.mp3', 'pluie remasterisée')
    const { files } = await fetchProject({ storage, project, local: NONE })
    const ref = project.tracks.find(t => t.name === 'Pluie')!
    expect(await files.get(ref.hash)?.blob.text()).toBe('pluie remasterisée')
    expect(files.get(ref.hash)?.hash).not.toBe(ref.hash)
  })

  it('échoue sur une panne réseau, au lieu de croire la piste disparue', async () => {
    const { storage, project } = await saved()
    storage.failOn = 'Pluie'
    await expect(fetchProject({ storage, project, local: NONE })).rejects.toThrow('réseau coupé')
  })

  it('laisse le jukebox intact si l’écriture échoue', async () => {
    const { storage, project } = await saved()
    const before = await visible()
    const { files } = await fetchProject({ storage, project, local: NONE })
    const db = trackLibraryDB()
    let writes = 0
    const breakdown = () => {
      if (++writes === 2) throw new Error('plus de place')
    }
    db.tracks.hook('creating', breakdown)
    try {
      await expect(replaceJukebox(project, files)).rejects.toThrow('plus de place')
    } finally {
      db.tracks.hook('creating').unsubscribe(breakdown)
    }
    expect(await visible()).toEqual(before)
  })
})

describe('listProjects', () => {
  it('ignore un fichier abîmé, en le comptant', async () => {
    const storage = await source({ '.mjlib-x': '' })
    await fillJukebox()
    await save(storage)
    await storage.write('.mjlib/projets/abime.json', '{')
    const { projects, unreadable } = await listProjects(storage)
    expect([projects.length, unreadable]).toEqual([1, 1])
  })

  it('est vide pour une source qui n’a jamais reçu de projet', async () => {
    expect(await listProjects(await source())).toEqual({ projects: [], unreadable: 0 })
  })
})

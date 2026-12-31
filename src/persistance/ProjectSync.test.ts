import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetCurrentProject, getCurrentProject, markProjectChanged, setCurrentProject } from '@/lib/currentProject'
import { createFileTrack } from '@/models/FileTrack'
import { createPlaylist } from '@/models/Playlist'
import { MemoryStorageProvider } from '@/storage/MemoryStorageProvider'
import { clearLibrary } from './ImportExportService'
import { readJukebox } from './JukeboxContent'
import { readProject, saveProject } from './LibraryProjectService'
import { DB_AddPlaylist } from './PlaylistService'
import { LOCK_EXPIRY, ProjectLockedError, releaseProject, takeProject } from './ProjectLock'
import { syncProject, watchJukebox } from './ProjectSync'
import { initTracksLibrary } from './TracksLibraryService'
import { DB_AddTrack, DB_GetTracks, DB_SetTrackPeaks, DB_UpdateTrack } from './TrackService'

// Juste ce que `currentProject` attend d'un navigateur.
const store = new Map<string, string>()
vi.stubGlobal('window', Object.assign(new EventTarget(), {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
}))

class Source extends MemoryStorageProvider {
  calls: string[] = []
  /** `before` : l'écriture n'arrive pas. `after` : elle arrive, mais la réponse se perd. */
  cut: 'before' | 'after' | null = null
  async list(...args: Parameters<MemoryStorageProvider['list']>) {
    this.calls.push(`list ${args[0]}`)
    return super.list(...args)
  }
  async write(path: string, data: Blob | string) {
    this.calls.push(`write ${path}`)
    if (this.cut === 'before') throw new TypeError('Failed to fetch')
    await super.write(path, data)
    if (this.cut === 'after') throw new TypeError('Failed to fetch')
  }
}

const addTrack = (name: string) => DB_AddTrack(createFileTrack(new File([name], 'x.mp3', { type: 'audio/mpeg' }), name))
const setVolume = async (initialVolume: number) => DB_UpdateTrack({ ...(await DB_GetTracks())[0], initialVolume })
const sync = (storage: Source, name = 'Ravenloft') => syncProject(storage, { name })
/** Exécute l’action comme si elle venait d’un autre navigateur. */
const onOtherDevice = async (action: () => Promise<unknown>) => {
  const mine = store.get('mjscreen.device')
  store.set('mjscreen.device', 'autre-poste')
  await action()
  if (mine) store.set('mjscreen.device', mine)
  else store.delete('mjscreen.device')
}

let storage: Source
const remote = async () => (await readProject(storage, getCurrentProject()!.projectId))!

beforeEach(async () => {
  forgetCurrentProject()
  await clearLibrary()
  await DB_AddPlaylist(createPlaylist('Bibliothèque'))
  await addTrack('Pluie')
  storage = new Source('Source')
  await initTracksLibrary(storage)
  const { project } = await saveProject({ storage, jukebox: await readJukebox(), name: 'Ravenloft' })
  setCurrentProject({ sourceId: 1, libraryId: 'lib', projectId: project.id, revision: project.revision })
  await takeProject(storage, project.id)
  storage.calls = []
  return watchJukebox(markProjectChanged)
})

describe('watchJukebox', () => {
  it('note les changements, mais pas les champs calculés', async () => {
    const [track] = await DB_GetTracks()
    await DB_SetTrackPeaks(track.id!, new Uint8Array([1]))
    expect(getCurrentProject()?.pending).toBeUndefined()
    await setVolume(0.2)
    expect(getCurrentProject()?.pending).toBeDefined()
  })
})

describe('syncProject', () => {
  it('n’écrit que le projet pour un simple réglage', async () => {
    await setVolume(0.2)
    expect(await sync(storage)).toBe('synced')
    expect((await remote()).tracks[0].initialVolume).toBe(0.2)
    expect(storage.calls).toEqual([`write .mjlib/projets/${getCurrentProject()!.projectId}.json`])
    expect(getCurrentProject()?.pending).toBeUndefined()
  })

  it('envoie une piste ajoutée, et suit le titre', async () => {
    await addTrack('Orage')
    await sync(storage, 'Strahd')
    expect(storage.paths()).toContain('pistes/Orage.mp3')
    expect(await remote()).toMatchObject({ name: 'Strahd', tracks: [{ name: 'Pluie' }, { name: 'Orage' }] })
  })

  it('n’écrit rien si le jukebox est revenu à son état enregistré', async () => {
    await setVolume(0.2)
    await setVolume(0.8)
    expect(await sync(storage)).toBe('synced')
    expect(storage.calls).toEqual([])
  })

  it('garde les changements hors ligne, et n’envoie que le dernier état', async () => {
    storage.cut = 'before'
    await setVolume(0.2)
    await expect(sync(storage)).rejects.toThrow('Failed to fetch')
    await setVolume(0.4)
    await expect(sync(storage)).rejects.toThrow('Failed to fetch')
    expect(getCurrentProject()?.pending).toBeDefined()
    storage.cut = null
    expect(await sync(storage)).toBe('synced')
    expect((await remote()).tracks[0].initialVolume).toBe(0.4)
  })

  it('reconnaît son propre enregistrement quand la réponse s’est perdue, même plusieurs fois', async () => {
    storage.cut = 'after'
    await setVolume(0.2)
    await expect(sync(storage)).rejects.toThrow()
    storage.cut = 'before'
    await setVolume(0.3)
    await expect(sync(storage)).rejects.toThrow()
    storage.cut = null
    expect(await sync(storage)).toBe('synced')
    expect((await remote()).tracks[0].initialVolume).toBe(0.3)
  })

  it('garde à envoyer un changement fait pendant l’envoi', async () => {
    await setVolume(0.2)
    const write = storage.write.bind(storage)
    storage.write = async (path, data) => {
      await write(path, data)
      await setVolume(0.6)
    }
    expect(await sync(storage)).toBe('synced')
    expect(getCurrentProject()?.pending).toBeDefined()
  })

  it('signale une version plus récente, ou un conflit, sans rien écraser', async () => {
    const link = getCurrentProject()!
    const elsewhere = await saveProject({ storage, jukebox: await readJukebox(), name: 'Ailleurs', id: link.projectId, knownRevisions: [link.revision] })
    expect(await sync(storage)).toBe('outdated')
    await setVolume(0.2)
    expect(await sync(storage)).toBe('conflict')
    expect((await remote()).revision).toBe(elsewhere.project.revision)
    expect(getCurrentProject()?.pending).toBeDefined()
  })

  it('n’envoie pas un jukebox vidé après avoir quitté le projet', async () => {
    const { projectId } = getCurrentProject()!
    await setVolume(0.2)
    const running = sync(storage)
    forgetCurrentProject()
    await clearLibrary()
    expect(await running).toBe('none')
    expect((await readProject(storage, projectId))?.tracks).toHaveLength(1)
    expect(getCurrentProject()).toBeNull()
  })
})

describe('verrou entre postes', () => {
  const id = () => getCurrentProject()!.projectId

  it('n’envoie rien tant qu’un autre poste a la main, puis reprend quand il la rend', async () => {
    await releaseProject(storage, id())
    await onOtherDevice(() => takeProject(storage, id()))
    await setVolume(0.2)
    await expect(syncProject(storage, { name: 'Ravenloft' })).rejects.toBeInstanceOf(ProjectLockedError)
    expect((await remote()).tracks[0].initialVolume).toBe(0.8)
    await onOtherDevice(() => releaseProject(storage, id()))
    expect(await syncProject(storage, { name: 'Ravenloft' })).toBe('synced')
    expect((await remote()).tracks[0].initialVolume).toBe(0.2)
  })

  it('se libère seul quand l’autre poste ne donne plus signe de vie', async () => {
    const now = Date.now()
    await releaseProject(storage, id())
    await onOtherDevice(() => takeProject(storage, id(), { now }))
    await expect(takeProject(storage, id(), { now: now + LOCK_EXPIRY - 1 })).rejects.toBeInstanceOf(ProjectLockedError)
    await takeProject(storage, id(), { now: now + LOCK_EXPIRY })
  })

  it('peut être repris de force : l’autre poste le perd', async () => {
    await releaseProject(storage, id())
    await onOtherDevice(() => takeProject(storage, id()))
    await takeProject(storage, id(), { force: true })
    await onOtherDevice(() => expect(takeProject(storage, id())).rejects.toBeInstanceOf(ProjectLockedError))
    // Le poste évincé ne peut pas non plus rendre une main qu’il n’a plus.
    await onOtherDevice(() => releaseProject(storage, id()))
    await onOtherDevice(() => expect(takeProject(storage, id())).rejects.toBeInstanceOf(ProjectLockedError))
  })

  it('laisse remonter une panne au lieu de croire la main libre', async () => {
    storage.read = async () => {
      throw new TypeError('Failed to fetch')
    }
    await expect(takeProject(storage, id())).rejects.toThrow('Failed to fetch')
  })
})

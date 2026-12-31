import { getCurrentProject, setCurrentProject } from '@/lib/currentProject'
import { imageLibraryDB } from './ImagePersistance'
import { readJukebox } from './JukeboxContent'
import { ProjectConflictError, readProject, saveProject, type SaveProjectOptions } from './LibraryProjectService'
import { takeProject } from './ProjectLock'
import { playlistLibraryDB } from './PlaylistPersistance'
import { trackLibraryDB } from './TrackPersistance'
import type { StorageProvider } from '@/storage/StorageProvider'

export type SyncOutcome =
  /** Le jukebox n'est lié à aucun projet, ou ne l'est plus. */
  | 'none'
  | 'synced'
  /** Rien à envoyer, mais un autre poste a enregistré une version plus récente. */
  | 'outdated'
  /** Des changements des deux côtés : à l'utilisateur de choisir. */
  | 'conflict'

/**
 * Aligne le projet de la source sur le jukebox : envoie ce qui a changé, ou vérifie
 * simplement qu'aucun autre poste n'est passé. Il n'y a pas de file d'enregistrements :
 * le jukebox local fait foi, et seul son dernier état est envoyé.
 */
export async function syncProject(
  storage: StorageProvider,
  { name, ...options }: { name: string } & Pick<SaveProjectOptions, 'describeTrack' | 'onProgress' | 'onLibraryChange'>,
): Promise<SyncOutcome> {
  const link = getCurrentProject()
  if (!link) return 'none'
  const known = [link.revision, link.attempt]
  // Un seul poste à la fois : lève `ProjectLockedError` si un autre a la main.
  await takeProject(storage, link.projectId)

  if (!link.pending) {
    const remote = await readProject(storage, link.projectId)
    return !remote || known.includes(remote.revision) ? 'synced' : 'outdated'
  }

  const jukebox = await readJukebox()
  // Le jukebox a pu être vidé ou remplacé pendant la lecture : ce contenu n'est plus celui du projet.
  const isSame = () => getCurrentProject()?.projectId === link.projectId
  if (!isSame()) return 'none'
  try {
    const { project } = await saveProject({
      ...options,
      storage,
      jukebox,
      name,
      id: link.projectId,
      knownRevisions: known,
      incremental: true,
      onBeforeWrite: (previous, next) => {
        const current = getCurrentProject()
        if (current && isSame()) setCurrentProject({ ...current, revision: previous ?? current.revision, attempt: next })
      },
    })
    const current = getCurrentProject()
    if (!current || !isSame()) return 'none'
    // Un changement arrivé pendant l'envoi reste à envoyer.
    const pending = current.pending === link.pending ? undefined : current.pending
    setCurrentProject({ ...current, revision: project.revision, attempt: undefined, pending })
    return 'synced'
  } catch (error) {
    if (error instanceof ProjectConflictError) return 'conflict'
    throw error
  }
}

/** Champs calculés par l'application : les remplir ne change rien au projet. */
const DERIVED = new Set(['hash', 'peaks', 'updatedAt'])

/** Appelle `onChange` à chaque écriture qui change le jukebox, d'où qu'elle vienne dans cet onglet. */
export function watchJukebox(onChange: () => void): () => void {
  const created = () => onChange()
  const deleted = () => onChange()
  const updated = (changes: object) => {
    if (Object.keys(changes).some(key => !DERIVED.has(key))) onChange()
  }
  const tables = [playlistLibraryDB().playlists, trackLibraryDB().tracks, imageLibraryDB().images]
  for (const table of tables) {
    table.hook('creating', created)
    table.hook('updating', updated)
    table.hook('deleting', deleted)
  }
  return () => {
    for (const table of tables) {
      table.hook('creating').unsubscribe(created)
      table.hook('updating').unsubscribe(updated)
      table.hook('deleting').unsubscribe(deleted)
    }
  }
}

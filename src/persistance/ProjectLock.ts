import { deviceId, deviceLabel } from '@/lib/device'
import { joinPath } from '@/lib/storagePath'
import { isStorageError, readText, type StorageProvider } from '@/storage/StorageProvider'
import { LIBRARY_PROJECTS_DIR } from './TracksLibraryFiles'

/** Le poste qui a la main la confirme à ce rythme. */
export const LOCK_RENEWAL = 60_000
/** Sans confirmation depuis ce délai (onglet fermé, poste éteint), la main est libre. */
export const LOCK_EXPIRY = 3 * LOCK_RENEWAL

/** Contenu de `.mjlib/projets/<id>.verrou` : quel poste a le projet ouvert. */
export interface ProjectLock {
  /** Navigateur qui a la main ; vide quand elle a été rendue. */
  holder: string
  label: string
  /** Dernière confirmation, en millisecondes. */
  at: number
}

/** Le projet est ouvert sur un autre poste. */
export class ProjectLockedError extends Error {
  readonly lock: ProjectLock

  constructor(lock: ProjectLock) {
    super(`Projet ouvert sur un autre poste (${lock.label}).`)
    this.name = 'ProjectLockedError'
    this.lock = lock
  }
}

const lockPath = (projectId: string) => joinPath(LIBRARY_PROJECTS_DIR, `${projectId}.verrou`)

/**
 * Prend ou confirme la main sur un projet ; lève `ProjectLockedError` si un autre poste
 * l'a, sauf avec `force`. Aucun de ces stockages n'offre de verrou atomique : deux postes
 * qui s'ouvrent au même instant se départagent à la confirmation suivante, et la révision
 * du projet empêche de toute façon l'un d'écraser l'autre.
 */
export async function takeProject(storage: StorageProvider, projectId: string, { force = false, now = Date.now() } = {}): Promise<void> {
  const current = await readLock(storage, projectId)
  const mine = current?.holder === deviceId()
  if (current && !mine && now - current.at < LOCK_EXPIRY && !force) throw new ProjectLockedError(current)
  // Vérifiée à chaque envoi, la main n'est réécrite qu'à l'approche de l'échéance.
  if (mine && now - current.at < LOCK_RENEWAL - 10_000) return
  await writeLock(storage, projectId, { holder: deviceId(), label: deviceLabel(), at: now })
}

/** Rend la main, si on l'a encore. Le fichier reste : le supprimer n'apporterait rien. */
export async function releaseProject(storage: StorageProvider, projectId: string): Promise<void> {
  const current = await readLock(storage, projectId)
  if (current?.holder === deviceId()) await writeLock(storage, projectId, { holder: '', label: '', at: 0 })
}

async function readLock(storage: StorageProvider, projectId: string): Promise<ProjectLock | null> {
  try {
    const { holder, label, at } = JSON.parse(await readText(storage, lockPath(projectId))) as Partial<ProjectLock>
    return holder && typeof at === 'number' ? { holder, label: String(label ?? ''), at } : null
  } catch (error) {
    // Absent ou illisible : personne n'a la main. Une panne, elle, doit remonter.
    if (isStorageError(error, 'not-found') || error instanceof SyntaxError) return null
    throw error
  }
}

const writeLock = (storage: StorageProvider, projectId: string, lock: ProjectLock) => storage.write(lockPath(projectId), JSON.stringify(lock))

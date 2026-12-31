/**
 * Projet de la bibliothèque auquel correspond le jukebox de ce navigateur, et où en est
 * sa synchronisation. En `localStorage` : ce qui reste à envoyer survit à la fermeture de l'onglet.
 */
export interface CurrentProject {
  /** Source branchée sur ce poste (base `TracksSources`). */
  sourceId: number
  /** Identifiant de la source dans son `config.json` : le même sur tous les postes. */
  libraryId: string
  projectId: string
  /** Dernière révision lue ou écrite par ce poste. */
  revision: string
  /**
   * Révision en cours d'écriture. Si la réponse se perd (réseau, onglet fermé), elle permet
   * de reconnaître notre propre enregistrement au lieu d'y voir celui d'un autre poste.
   */
  attempt?: string
  /** Présent s'il reste des changements à envoyer ; retiré au sort à chaque changement. */
  pending?: string
}

const KEY = 'mjscreen.currentProject'
const CHANGED = 'mjscreen:current-project'

// `useSyncExternalStore` exige la même référence tant que rien n'a changé.
let cache: { raw: string | null; value: CurrentProject | null } = { raw: null, value: null }

export function getCurrentProject(): CurrentProject | null {
  const raw = window.localStorage.getItem(KEY)
  if (raw !== cache.raw) cache = { raw, value: parse(raw) }
  return cache.value
}

function parse(raw: string | null): CurrentProject | null {
  try {
    const value = JSON.parse(raw ?? 'null') as Partial<CurrentProject> | null
    return value?.sourceId && value.libraryId && value.projectId && value.revision ? (value as CurrentProject) : null
  } catch {
    return null
  }
}

export function setCurrentProject(project: CurrentProject | null): void {
  if (project) window.localStorage.setItem(KEY, JSON.stringify(project))
  else window.localStorage.removeItem(KEY)
  window.dispatchEvent(new Event(CHANGED))
}

/**
 * À appeler avant de vider le jukebox ou de le remplacer par un fichier importé : sinon la
 * synchronisation écraserait le projet avec un contenu qui n'est pas le sien.
 */
export function forgetCurrentProject(): void {
  setCurrentProject(null)
}

/** Note que le jukebox a changé depuis le dernier envoi. Sans effet hors projet. */
export function markProjectChanged(): void {
  const project = getCurrentProject()
  if (project) setCurrentProject({ ...project, pending: crypto.randomUUID() })
}

/** Préviens à chaque changement, y compris fait dans un autre onglet. */
export function subscribeCurrentProject(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener()
  }
  window.addEventListener(CHANGED, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGED, listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** Un seul enregistrement ou remplacement de projet à la fois, tous onglets confondus. */
export function withProjectLock<T>(action: () => Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return action()
  return navigator.locks.request('mjscreen-project', action) as Promise<T>
}

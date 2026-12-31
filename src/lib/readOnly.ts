/**
 * Lecture seule imposée au jukebox, quand le projet ouvert ne peut pas être modifié ici.
 * Les pistes se lancent toujours : seule l’organisation est bloquée, comme en mode Jeu.
 */
let readOnly = false
const listeners = new Set<() => void>()

export const isReadOnly = () => readOnly

export function setReadOnly(value: boolean): void {
  if (value === readOnly) return
  readOnly = value
  listeners.forEach(listener => listener())
}

export function subscribeReadOnly(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

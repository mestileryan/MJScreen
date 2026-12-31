'use client'

import { useCookieState } from './useCookieState'

const BOOLEAN_COOKIE = { trueValue: 'true', falseValue: 'false' }

/**
 * Préférences du poste liées à la bibliothèque de pistes. En cookie comme les
 * préférences d'affichage : elles décrivent ce poste, pas la bibliothèque.
 */
export function useLibraryPrefs() {
  // La bibliothèque est encore expérimentale : sans cette option, le jukebox n'en
  // montre rien (ni onglet, ni sélecteur derrière le « + », ni proposition de rangement).
  const [libraryEnabled, setLibraryEnabled] = useCookieState('tracksLibraryEnabled', false, BOOLEAN_COOKIE)
  // Une piste importée dans le jukebox et inconnue de la bibliothèque : on propose
  // de l'y ranger. Désactivé par défaut, et sans objet tant qu'aucune source n'existe.
  const [offerToLibrary, setOfferToLibrary] = useCookieState('offerToLibrary', false, BOOLEAN_COOKIE)

  return {
    libraryEnabled,
    setLibraryEnabled,
    offerToLibrary: libraryEnabled && offerToLibrary,
    setOfferToLibrary,
  }
}

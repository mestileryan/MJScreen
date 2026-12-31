import type { PlaylistMode } from './Playlist'
import type TrackEffects from './TrackEffects'

/** Version du schéma des fichiers `.mjlib/projets/*.json` écrite par cette version de l'application. */
export const PROJECT_SCHEMA_VERSION = 1

export interface ProjectPlaylist {
  name: string
  order: number
  width?: number
  mode: PlaylistMode
  fadeIn: number
  fadeOut: number
  archive?: boolean
}

/** Renvoi vers un fichier de la source : son contenu fait foi, son chemin n'est qu'un raccourci. */
export interface ProjectFileRef {
  /** Empreinte SHA-256 du contenu. */
  hash: string
  path: string
  size: number
  /** Type MIME d'origine : les clouds ne le restituent pas toujours. */
  type: string
}

interface ProjectItem extends ProjectFileRef {
  name: string
  order: number
  /** Rang de la playlist dans `playlists`. */
  playlistIndex: number
}

export interface ProjectTrack extends ProjectItem {
  initialVolume: number
  loop: boolean
  iconName?: string
  iconColor?: string
  effects?: TrackEffects
}

export interface ProjectImage extends ProjectItem {
  createdAt: number
  updatedAt: number
}

/**
 * Un jukebox enregistré dans une source : tous ses réglages, et des renvois vers
 * les pistes et les images, qui restent des fichiers à part.
 */
export default interface LibraryProject {
  schemaVersion: typeof PROJECT_SCHEMA_VERSION
  /** Identifiant stable : renommer le projet n'en crée pas un autre. */
  id: string
  name: string
  /** Tiré au sort à chaque enregistrement : révèle une modification faite ailleurs. */
  revision: string
  /** Date d'enregistrement, ISO 8601. */
  savedAt: string
  playlists: ProjectPlaylist[]
  tracks: ProjectTrack[]
  images: ProjectImage[]
}

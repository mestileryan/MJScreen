import type LibraryProject from '@/models/LibraryProject'
import { PROJECT_SCHEMA_VERSION, type ProjectImage, type ProjectPlaylist, type ProjectTrack } from '@/models/LibraryProject'
import type { PlaylistMode } from '@/models/Playlist'
import { DEFAULT_EFFECTS, type default as TrackEffects } from '@/models/TrackEffects'
import type { DocumentSchema } from './documentSchema'
import { expectArray, expectObject, expectRelativePath, expectString, optionalNumber, SchemaError, withoutUndefined, type JsonObject } from './validation'

const MODES: PlaylistMode[] = ['libre', 'enchainement', 'classique']

function expectNumber(value: unknown, location: string): number {
  const number = optionalNumber(value, location)
  if (number === undefined) throw new SchemaError(location, 'nombre attendu')
  return number
}

function optionalText(value: unknown, location: string): string | undefined {
  return value === undefined ? undefined : expectString(value, location, { allowEmpty: true })
}

function validatePlaylist(value: unknown, location: string): ProjectPlaylist {
  const playlist = expectObject(value, location)
  const mode = MODES.find(m => m === playlist.mode)
  if (!mode) throw new SchemaError(`${location}.mode`, `mode inconnu « ${String(playlist.mode)} »`)
  return withoutUndefined({
    name: expectString(playlist.name, `${location}.name`, { allowEmpty: true }),
    order: expectNumber(playlist.order, `${location}.order`),
    width: optionalNumber(playlist.width, `${location}.width`),
    mode,
    fadeIn: expectNumber(playlist.fadeIn, `${location}.fadeIn`),
    fadeOut: expectNumber(playlist.fadeOut, `${location}.fadeOut`),
    archive: playlist.archive === true ? true : undefined,
  })
}

/** Champs communs aux pistes et aux images. */
function validateItem(item: JsonObject, location: string, playlistCount: number) {
  const playlistIndex = expectNumber(item.playlistIndex, `${location}.playlistIndex`)
  if (!Number.isInteger(playlistIndex) || playlistIndex < 0 || playlistIndex >= playlistCount) {
    throw new SchemaError(`${location}.playlistIndex`, `aucune playlist au rang ${playlistIndex}`)
  }
  return {
    name: expectString(item.name, `${location}.name`, { allowEmpty: true }),
    hash: expectString(item.hash, `${location}.hash`),
    path: expectRelativePath(item.path, `${location}.path`),
    size: expectNumber(item.size, `${location}.size`),
    type: expectString(item.type, `${location}.type`, { allowEmpty: true }),
    order: expectNumber(item.order, `${location}.order`),
    playlistIndex,
  }
}

/** Effets complétés par leurs valeurs neutres ; un fondu absent le reste (il suit la playlist). */
function optionalEffects(value: unknown, location: string): TrackEffects | undefined {
  if (value === undefined) return undefined
  const effects = expectObject(value, location)
  const read = Object.fromEntries(
    ['fadeIn', 'fadeOut', ...Object.keys(DEFAULT_EFFECTS)].map(key => [key, optionalNumber(effects[key], `${location}.${key}`)]),
  )
  return { ...DEFAULT_EFFECTS, ...withoutUndefined(read) }
}

function validateTrack(value: unknown, location: string, playlistCount: number): ProjectTrack {
  const track = expectObject(value, location)
  return withoutUndefined({
    ...validateItem(track, location, playlistCount),
    initialVolume: expectNumber(track.initialVolume, `${location}.initialVolume`),
    loop: track.loop === true,
    iconName: optionalText(track.iconName, `${location}.iconName`),
    iconColor: optionalText(track.iconColor, `${location}.iconColor`),
    effects: optionalEffects(track.effects, `${location}.effects`),
  })
}

function validateImage(value: unknown, location: string, playlistCount: number): ProjectImage {
  const image = expectObject(value, location)
  return {
    ...validateItem(image, location, playlistCount),
    createdAt: expectNumber(image.createdAt, `${location}.createdAt`),
    updatedAt: expectNumber(image.updatedAt, `${location}.updatedAt`),
  }
}

export const libraryProjectSchema: DocumentSchema<LibraryProject> = {
  fileName: 'projet',
  version: PROJECT_SCHEMA_VERSION,
  // Ajouter ici `n: doc => …` à chaque montée de version, sans jamais en retirer.
  migrations: {},
  validate: document => {
    const playlists = expectArray(document.playlists, 'playlists').map((p, i) => validatePlaylist(p, `playlists[${i}]`))
    return {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: expectString(document.id, 'id'),
      name: expectString(document.name, 'name'),
      revision: expectString(document.revision, 'revision'),
      savedAt: expectString(document.savedAt, 'savedAt'),
      playlists,
      tracks: expectArray(document.tracks, 'tracks').map((t, i) => validateTrack(t, `tracks[${i}]`, playlists.length)),
      images: expectArray(document.images, 'images').map((t, i) => validateImage(t, `images[${i}]`, playlists.length)),
    }
  },
}

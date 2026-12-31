import { sha256Hex } from '@/lib/fileHash'
import type LibraryProject from '@/models/LibraryProject'
import type { ProjectFileRef, ProjectImage, ProjectPlaylist, ProjectTrack } from '@/models/LibraryProject'
import { imageLibraryDB } from './ImagePersistance'
import { playlistLibraryDB } from './PlaylistPersistance'
import { DB_GetPlaylists } from './PlaylistService'
import { trackLibraryDB } from './TrackPersistance'
import { DB_AddSharedBlob } from './TrackService'

/** Un élément tel qu'il est dans le navigateur : pas encore de chemin, mais son contenu. */
type Local<T extends ProjectFileRef> = Omit<T, 'path'> & { blob: Blob }

/** Le jukebox du navigateur, prêt à être comparé au contenu d'une source. */
export interface JukeboxContent {
  playlists: ProjectPlaylist[]
  tracks: (Local<ProjectTrack> & { peaks?: Uint8Array })[]
  images: Local<ProjectImage>[]
}

/** Contenu retrouvé pour un renvoi, avec son empreinte réelle. */
export interface FoundFile {
  blob: Blob
  hash: string
}

/**
 * Lit le jukebox entier, empreintes comprises. Elles sont mémorisées :
 * seul le premier passage lit réellement tous les fichiers.
 */
export async function readJukebox(onProgress?: (done: number, total: number) => void): Promise<JukeboxContent> {
  const db = trackLibraryDB()
  const [playlists, trackRows, blobRows, imageRows] = await Promise.all([
    DB_GetPlaylists(),
    db.tracks.toArray(),
    db.blobs.toArray(),
    imageLibraryDB().images.toArray(),
  ])
  const shared = new Map(blobRows.map(row => [row.id, row.blob] as const))
  const sharedHashes = new Map<number, string>()
  // Comme à l'affichage : un élément sans playlist retombe dans la première.
  const playlistIndex = (id: number | null | undefined) => Math.max(0, playlists.findIndex(p => p.id === id))

  const tracks: JukeboxContent['tracks'] = []
  for (const [i, row] of trackRows.entries()) {
    onProgress?.(i, trackRows.length)
    const blob = row.blob ?? (row.blobId != null ? shared.get(row.blobId) : undefined)
    if (!blob) continue
    const hash = row.hash ?? (row.blobId != null ? sharedHashes.get(row.blobId) : undefined) ?? (await sha256Hex(blob))
    if (row.blobId != null) sharedHashes.set(row.blobId, hash)
    if (!row.hash && row.id != null) await db.tracks.update(row.id, { hash })
    tracks.push({
      name: row.name,
      hash,
      size: blob.size,
      type: blob.type,
      order: row.order ?? 0,
      playlistIndex: playlistIndex(row.playlistId),
      initialVolume: row.initialVolume ?? 0.8,
      loop: row.loop ?? false,
      iconName: row.iconName,
      iconColor: row.iconColor,
      effects: row.effects,
      blob,
      peaks: row.peaks,
    })
  }

  const images: JukeboxContent['images'] = []
  for (const row of imageRows) {
    const hash = row.hash ?? (await sha256Hex(row.blob))
    if (!row.hash && row.id != null) await imageLibraryDB().images.update(row.id, { hash })
    images.push({
      name: row.name,
      hash,
      size: row.blob.size,
      type: row.blob.type,
      order: row.order ?? 0,
      playlistIndex: playlistIndex(row.playlistId),
      createdAt: row.createdAt ?? Date.now(),
      updatedAt: row.updatedAt ?? Date.now(),
      blob: row.blob,
    })
  }

  return {
    playlists: playlists.map(({ name, order, width, mode, fadeIn, fadeOut, archive }) => ({ name, order, width, mode, fadeIn, fadeOut, archive })),
    tracks,
    images,
  }
}

/**
 * Remplace le jukebox par un projet. `files` donne le contenu de chaque renvoi, par
 * empreinte ; un élément sans contenu est laissé de côté.
 *
 * Le nouveau contenu est écrit d'abord, l'ancien effacé ensuite : si l'écriture
 * échoue (plus de place), elle est annulée et le jukebox reste comme il était.
 */
export async function replaceJukebox(
  project: LibraryProject,
  files: ReadonlyMap<string, FoundFile>,
  peaks: ReadonlyMap<string, Uint8Array> = new Map(),
): Promise<void> {
  const tables = [playlistLibraryDB().playlists, trackLibraryDB().tracks, trackLibraryDB().blobs, imageLibraryDB().images]
  const oldKeys = await Promise.all(tables.map(table => table.toCollection().primaryKeys()))

  try {
    await writeProject(project, files, peaks)
  } catch (error) {
    for (const [i, table] of tables.entries()) {
      const old = new Set(oldKeys[i])
      await table.bulkDelete((await table.toCollection().primaryKeys()).filter(key => !old.has(key)))
    }
    throw error
  }
  for (const [i, table] of tables.entries()) await table.bulkDelete(oldKeys[i])
}

async function writeProject(project: LibraryProject, files: ReadonlyMap<string, FoundFile>, peaks: ReadonlyMap<string, Uint8Array>) {
  const playlistIds: number[] = []
  for (const playlist of project.playlists) playlistIds.push(await playlistLibraryDB().playlists.add({ ...playlist }))

  const uses = new Map<string, number>()
  for (const { hash } of project.tracks) uses.set(hash, (uses.get(hash) ?? 0) + 1)
  const sharedIds = new Map<string, number>()

  for (const track of project.tracks) {
    const found = files.get(track.hash)
    if (!found) continue
    // Un même fichier utilisé par plusieurs pistes n'est rangé qu'une fois.
    let blobId = sharedIds.get(track.hash)
    if (blobId === undefined && (uses.get(track.hash) ?? 0) > 1) {
      blobId = await DB_AddSharedBlob(typed(found.blob, track.type))
      sharedIds.set(track.hash, blobId)
    }
    await trackLibraryDB().tracks.add({
      name: track.name,
      initialVolume: track.initialVolume,
      iconName: track.iconName,
      iconColor: track.iconColor,
      order: track.order,
      playlistId: playlistIds[track.playlistIndex],
      loop: track.loop,
      effects: track.effects,
      hash: found.hash,
      peaks: peaks.get(found.hash),
      ...(blobId !== undefined ? { blobId } : { blob: typed(found.blob, track.type) }),
    })
  }

  for (const image of project.images) {
    const found = files.get(image.hash)
    if (!found) continue
    await imageLibraryDB().images.add({
      name: image.name,
      blob: typed(found.blob, image.type),
      order: image.order,
      playlistId: playlistIds[image.playlistIndex],
      createdAt: image.createdAt,
      updatedAt: image.updatedAt,
      hash: found.hash,
    })
  }
}

function typed(blob: Blob, type: string): Blob {
  return blob.type === type ? blob : blob.slice(0, blob.size, type)
}

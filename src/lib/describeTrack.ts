import type { IndexedTrack } from '@/models/TracksLibraryIndex'
import { readAudioDuration } from './audioDuration'
import { readAudioMeta } from './audioMeta'

/** Durée et métadonnées d’un fichier audio, telles que l’index les range. */
export async function describeTrack(blob: Blob): Promise<Pick<IndexedTrack, 'duration' | 'meta'>> {
  const [duration, meta] = await Promise.all([readAudioDuration(blob), readAudioMeta(blob)])
  return { meta, ...(duration !== null && { duration }) }
}

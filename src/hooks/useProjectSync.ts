'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentProject, markProjectChanged, subscribeCurrentProject, withProjectLock } from '@/lib/currentProject'
import { describeTrack } from '@/lib/describeTrack'
import { currentProjectTitle } from '@/lib/projectTitle'
import { LOCK_RENEWAL, ProjectLockedError, releaseProject } from '@/persistance/ProjectLock'
import { isReadOnly, setReadOnly } from '@/lib/readOnly'
import { ProjectError } from '@/persistance/LibraryProjectService'
import { syncProject, watchJukebox } from '@/persistance/ProjectSync'
import { DB_GetTracksSources, type StoredTracksSource } from '@/persistance/TracksSourceService'
import { CLOUD_LABELS } from '@/storage/cloud/CloudStorage'
import { cloudConnected, cloudSignOut } from '@/storage/cloud/cloudProviders'
import { NotConnectedError } from '@/storage/cloud/oauth'
import { queryFolderPermission } from '@/storage/local/localFolder'
import { isStorageError } from '@/storage/StorageProvider'
import { announceSourceWork, describeError, storageFor } from './useTracksLibrary'

export interface ProjectSyncStatus {
  step: 'synced' | 'waiting' | 'saving' | 'offline' | 'disconnected' | 'locked' | 'outdated' | 'conflict' | 'error'
  text: string
  details?: string
}

/** Délai entre un changement et son envoi : regroupe une série de réglages. */
const SEND_DELAY = 4_000
/** Attentes successives après un échec ; le retour du réseau relance aussitôt. */
const RETRY_DELAYS = [10_000, 30_000, 60_000, 300_000]

const WAITING: ProjectSyncStatus = { step: 'waiting', text: 'Modifications à envoyer' }

const isNetworkError = (error: unknown) => !navigator.onLine || (error instanceof TypeError && /fetch|network|load failed/i.test(error.message))

/**
 * Tient à jour, dans sa source, le projet auquel le jukebox est lié. Tout changement est
 * noté dans le navigateur puis envoyé quelques secondes après ; sans réseau ou sans
 * connexion, il attend, même si l'onglet est fermé entre-temps.
 *
 * Un seul poste a la main sur un projet, et la confirme chaque minute. Les autres, ou
 * celui dont la version est dépassée, passent en lecture seule. Hors ligne, on ne peut
 * rien vérifier : le poste reste modifiable, et un conflit éventuel sera signalé au retour.
 */
export function useProjectSync(enabled: boolean): { status: ProjectSyncStatus | null; syncNow: () => void } {
  const [status, setStatus] = useState<ProjectSyncStatus | null>(null)
  const syncRef = useRef<() => void>(() => undefined)

  // Même bibliothèque désactivée, les changements sont notés : ils partiront si on la réactive.
  // En lecture seule, boucle et volume se règlent encore pour la séance : ce n'est pas un changement du projet.
  useEffect(
    () =>
      watchJukebox(() => {
        if (!isReadOnly()) markProjectChanged()
      }),
    [],
  )

  useEffect(() => {
    if (!enabled) return
    let stopped = false
    let running = false
    let again = false
    let failures = 0
    /** Projet sur lequel ce poste a la main. */
    let held: { row: StoredTracksSource; projectId: string } | null = null
    let timer: number | undefined

    const show = (next: ProjectSyncStatus | null) => {
      if (stopped) return
      setStatus(next)
      // Pendant un envoi ou une coupure, on garde l'état précédent plutôt que de basculer.
      if (!next || next.step === 'synced' || next.step === 'waiting' || next.step === 'conflict') setReadOnly(false)
      else if (next.step === 'locked' || next.step === 'outdated') setReadOnly(true)
    }
    const schedule = (delay: number) => {
      window.clearTimeout(timer)
      timer = stopped ? undefined : window.setTimeout(() => void sync(), delay)
    }

    const attempt = async () => {
      const link = getCurrentProject()
      if (held && held.projectId !== link?.projectId) {
        const { row, projectId } = held
        held = null
        // Au mieux : si cela échoue, la main se libère d'elle-même.
        void releaseProject(storageFor(row), projectId).catch(() => undefined)
      }
      if (!link) return show(null)
      const row = (await DB_GetTracksSources()).find(source => source.id === link.sourceId)
      if (!row) return show({ step: 'disconnected', text: 'La source de ce projet n’est plus branchée' })
      const label = row.kind === 'local' ? row.handle.name : CLOUD_LABELS[row.kind]
      const disconnected: ProjectSyncStatus = { step: 'disconnected', text: `${label} est à reconnecter` }
      const offline: ProjectSyncStatus = { step: 'offline', text: 'Hors ligne : envoi au retour du réseau' }
      if (row.kind === 'local' ? (await queryFolderPermission(row.handle)) !== 'granted' : !cloudConnected(row.kind)) return show(disconnected)
      if (row.kind !== 'local' && !navigator.onLine) return show(offline)

      const saving: ProjectSyncStatus = { step: 'saving', text: 'Enregistrement…' }
      if (link.pending && !isReadOnly()) show(saving)
      let libraryChanged = false
      try {
        const outcome = await withProjectLock(() =>
          syncProject(storageFor(row), {
            name: currentProjectTitle(),
            describeTrack,
            onProgress: ({ done, total }) => show({ ...saving, text: `Envoi : ${done} sur ${total}…` }),
            onLibraryChange: () => {
              libraryChanged = true
              announceSourceWork(row.id, 'start')
            },
          }),
        )
        failures = 0
        held = { row, projectId: link.projectId }
        const more = !!getCurrentProject()?.pending
        if (outcome === 'none') show(null)
        else if (outcome === 'outdated') show({ step: 'outdated', text: 'Version plus récente disponible' })
        else if (outcome === 'conflict') show({ step: 'conflict', text: 'Modifié aussi sur un autre poste' })
        else show(more ? WAITING : { step: 'synced', text: 'Synchronisé' })
        if (outcome === 'synced' && more) schedule(SEND_DELAY)
      } catch (error) {
        if (error instanceof NotConnectedError || isStorageError(error, 'permission-denied')) {
          // Un jeton refusé est oublié : sinon « reconnecter » le réutiliserait.
          if (row.kind !== 'local' && isStorageError(error, 'permission-denied')) cloudSignOut(row.kind)
          return show(disconnected)
        }
        if (error instanceof ProjectLockedError) {
          held = null
          // Revérifié à chaque minute : la main se libère quand l'autre poste ferme le projet.
          return show({ step: 'locked', text: `Projet ouvert sur un autre poste (${error.lock.label})` })
        }
        if (isNetworkError(error)) show(offline)
        else if (error instanceof ProjectError) show({ step: 'error', text: error.message })
        else show({ ...describeError(error), step: 'error', text: 'Échec de l’envoi, nouvel essai à venir' })
        schedule(RETRY_DELAYS[Math.min(failures++, RETRY_DELAYS.length - 1)])
      } finally {
        if (libraryChanged) announceSourceWork(row.id, 'end')
      }
    }

    const sync = async () => {
      if (stopped) return
      if (running) {
        again = true
        return
      }
      window.clearTimeout(timer)
      timer = undefined
      running = true
      try {
        do {
          again = false
          await attempt()
        } while (again && !stopped)
      } catch (error) {
        show({ ...describeError(error), step: 'error' })
      } finally {
        running = false
      }
    }
    syncRef.current = () => void sync()

    const onLink = () => {
      // Pendant un envoi, c'est lui qui écrit ; il reprogramme ce qui serait arrivé entre-temps.
      if (running) return
      if (!getCurrentProject()?.pending) return void sync()
      // Le délai court depuis le premier changement : une longue série part au fur et à mesure.
      if (timer === undefined) {
        show(WAITING)
        schedule(SEND_DELAY)
      }
    }
    const onOnline = () => void sync()
    const onVisibility = () => {
      // Au retour, un autre poste est peut-être passé ; au départ, l'onglet va peut-être se fermer.
      if (document.visibilityState === 'visible' || getCurrentProject()?.pending) void sync()
    }

    const heartbeat = window.setInterval(() => void sync(), LOCK_RENEWAL)
    const unsubscribe = subscribeCurrentProject(onLink)
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibility)
    void sync()
    return () => {
      stopped = true
      window.clearTimeout(timer)
      window.clearInterval(heartbeat)
      setReadOnly(false)
      unsubscribe()
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled])

  const syncNow = useCallback(() => syncRef.current(), [])
  return { status: enabled ? status : null, syncNow }
}

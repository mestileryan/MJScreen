'use client'

import { CircleX, CloudUpload, FileMusic, FolderOpen, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ProjectSyncStatus } from '@/hooks/useProjectSync'
import { describeError, useTracksLibrary, type TracksSource, type UserMessage } from '@/hooks/useTracksLibrary'
import { publicUrl } from '@/lib/basePath'
import { getCurrentProject, setCurrentProject, subscribeCurrentProject, withProjectLock } from '@/lib/currentProject'
import { describeTrack } from '@/lib/describeTrack'
import { currentProjectTitle, saveProjectTitle } from '@/lib/projectTitle'
import type LibraryProject from '@/models/LibraryProject'
import { readJukebox, replaceJukebox } from '@/persistance/JukeboxContent'
import {
  fetchProject,
  listProjects,
  ProjectConflictError,
  ProjectError,
  saveProject,
  type FetchProjectResult,
  type ProjectProgress,
  type SaveProjectResult,
} from '@/persistance/LibraryProjectService'
import { ProjectLockedError, releaseProject, takeProject, type ProjectLock } from '@/persistance/ProjectLock'
import ConfirmationModal from './ConfirmationModal'
import TooltipButton from './TooltipButton'
import TracksLibrarySourceCard from './TracksLibrarySourceCard'
import { ActionButton, Message } from './TracksLibraryUi'

type ReadySource = TracksSource & { status: { step: 'ready' } }

/** Un projet et la source qui le porte. */
interface ListedProject {
  source: ReadySource
  project: LibraryProject
}

/** Question en attente de réponse. */
type Question =
  | { kind: 'conflict'; source: ReadySource; current: LibraryProject; reason: 'changed' | 'same-name'; thenOpen?: ListedProject }
  | { kind: 'replace'; target: ListedProject }
  | { kind: 'missing'; target: ListedProject; result: FetchProjectResult; peaks: Map<string, Uint8Array> }
  /** Ouvert sur un autre poste ; `retry` recommence en prenant la main. */
  | { kind: 'locked'; lock: ProjectLock; retry: () => void; saveApart?: () => void }

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count > 1 ? many : one}`

const formatDate = (iso: string) => new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })

const isReady = (source: TracksSource): source is ReadySource => source.status.step === 'ready'

function describeSave({ sent, reused }: SaveProjectResult): string {
  const parts = [sent && `${plural(sent, 'piste envoyée', 'pistes envoyées')}`, reused && `${plural(reused, 'piste')} déjà sur place`].filter(Boolean)
  return `Projet enregistré${parts.length ? ` : ${parts.join(', ')}` : ''}.`
}

function toMessage(error: unknown): UserMessage {
  if (error instanceof ProjectError) return { text: error.message }
  if (error instanceof Error && (error.name === 'QuotaExceededError' || error.message.includes('QuotaExceeded'))) {
    return { text: 'Il n’y a plus assez de place dans ce navigateur. Votre jukebox n’a pas été modifié.', details: error.message }
  }
  return describeError(error)
}

/**
 * Projets rangés dans la bibliothèque : enregistrer le jukebox dans une source, ou
 * en ouvrir un. Un projet ne contient que ses réglages et des renvois ; ses pistes
 * rejoignent celles de la source, et sont recopiées dans le navigateur à l’ouverture
 * pour que la partie ne dépende pas du réseau.
 */
export default function ProjectsModal({ syncStatus, onClose }: { syncStatus: ProjectSyncStatus | null; onClose: () => void }) {
  const library = useTracksLibrary()
  const { state, withStorage } = library
  const current = useSyncExternalStore(subscribeCurrentProject, getCurrentProject, () => null)
  const [chosenSource, setChosenSource] = useState<number | null>(null)
  const [listed, setListed] = useState<ListedProject[] | null>(null)
  const [listProblem, setListProblem] = useState<UserMessage | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<({ tone: 'normal' | 'error' } & UserMessage) | null>(null)
  const [question, setQuestion] = useState<Question | null>(null)

  const sources = useMemo(() => (state.step === 'ready' ? state.sources : []), [state])
  const ready = useMemo(() => sources.filter(isReady), [sources])
  const opening = sources.some(s => s.status.step === 'opening')
  const attention = sources.filter(s => s.status.step !== 'ready' && s.status.step !== 'opening')
  const linked = current && ready.find(s => s.status.library.config.id === current.libraryId)
  const target = ready.find(s => s.id === chosenSource) ?? linked ?? ready.find(s => s.isDefault) ?? ready[0]
  const updating = !!linked && target?.id === linked.id

  // Source débranchée puis rebranchée : même bibliothèque, autre identifiant sur ce poste.
  const linkedId = linked?.id
  useEffect(() => {
    const link = getCurrentProject()
    if (link && linkedId !== undefined && link.sourceId !== linkedId) setCurrentProject({ ...link, sourceId: linkedId })
  }, [linkedId])

  // La liste ne dépend que des sources ouvertes, pas de leur indexation en cours.
  const readyIds = ready.map(s => s.id).join(',')
  useEffect(() => {
    if (!readyIds) return
    let alive = true
    void (async () => {
      const results = await Promise.allSettled(ready.map(async source => ({ source, ...(await listProjects(source.storage)) })))
      if (!alive) return
      const found = results.flatMap(r => (r.status === 'fulfilled' ? r.value.projects.map(project => ({ source: r.value.source, project })) : []))
      setListed(found.sort((a, b) => b.project.savedAt.localeCompare(a.project.savedAt)))
      const failed = results.find(r => r.status === 'rejected')
      const unreadable = results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? r.value.unreadable : 0), 0)
      if (failed) setListProblem({ ...describeError(failed.reason), text: 'Certains projets n’ont pas pu être lus.' })
      else setListProblem(unreadable ? { text: `${plural(unreadable, 'projet illisible', 'projets illisibles')}, ou d’une version plus récente de MJScreen.` } : null)
    })()
    return () => {
      alive = false
    }
    // `ready` change à chaque piste indexée : seul l’ensemble des sources compte.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyIds])

  const showProgress = useCallback(({ step, done, total }: ProjectProgress) => {
    setBusy(`${step === 'send' ? 'Envoi' : 'Téléchargement'} : ${done} sur ${total}…`)
  }, [])
  const showReading = useCallback((done: number, total: number) => setBusy(`Lecture du jukebox : ${done} sur ${total}…`), [])

  // Fermer l’onglet en plein envoi ou en pleine ouverture laisserait le travail à moitié fait.
  const reloading = useRef(false)
  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => {
      if (!reloading.current) event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  async function run(action: () => Promise<void>) {
    setMessage(null)
    setQuestion(null)
    setBusy('Préparation…')
    try {
      await action()
    } catch (error) {
      setMessage({ tone: 'error', ...toMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  /** Enregistre dans la source ; `onto` désigne le projet à écraser en connaissance de cause. */
  async function save(source: ReadySource, { onto, asNew = false, thenOpen, force = false }: { onto?: LibraryProject; asNew?: boolean; thenOpen?: ListedProject; force?: boolean } = {}) {
    await run(async () => {
      const libraryId = source.status.library.config.id
      const name = currentProjectTitle()
      let opened = false
      try {
        const result = await withProjectLock(() => withStorage(source.id, async storage => {
          // Relu ici : la synchronisation a pu enregistrer pendant qu’on attendait notre tour.
          const link = getCurrentProject()
          const known = !asNew && !onto && link?.libraryId === libraryId ? link : null
          if (!known && !onto && !asNew) {
            // Un projet du même nom existe déjà : sans doute celui-ci, venu d’un autre poste.
            const twin = (await listProjects(storage)).projects.find(p => p.name.toLowerCase() === name.toLowerCase())
            if (twin) {
              setQuestion({ kind: 'conflict', source, current: twin, reason: 'same-name', thenOpen })
              return null
            }
          }
          const id = onto?.id ?? known?.projectId
          if (id) await takeProject(storage, id, { force })
          const jukebox = await readJukebox(showReading)
          return saveProject({
            storage,
            jukebox,
            name,
            id,
            // Si le projet change encore pendant la question, on la repose plutôt que d’écraser.
            knownRevisions: onto ? [onto.revision] : [known?.revision, known?.attempt],
            describeTrack,
            onProgress: showProgress,
          })
        }))
        if (!result) return
        setCurrentProject({ sourceId: source.id, libraryId, projectId: result.project.id, revision: result.project.revision })
        setListed(list => [{ source, project: result.project }, ...(list ?? []).filter(p => p.project.id !== result.project.id || p.source.id !== source.id)])
        setMessage({ tone: 'normal', text: describeSave(result) })
        opened = true
      } catch (error) {
        if (error instanceof ProjectLockedError) {
          return setQuestion({
            kind: 'locked',
            lock: error.lock,
            retry: () => void save(source, { onto, thenOpen, force: true }),
            saveApart: () => void save(source, { asNew: true, thenOpen }),
          })
        }
        if (!(error instanceof ProjectConflictError)) throw error
        setQuestion({ kind: 'conflict', source, current: error.current, reason: 'changed', thenOpen })
      }
      // Hors du `try` : un verrou rencontré ici concerne l’autre projet.
      if (opened && thenOpen) await load(thenOpen)
    })
  }

  /** Ouvre un projet ; s’il est ouvert ailleurs, demande d’abord, sauf avec `force`. */
  async function load(target: ListedProject, force = false) {
    try {
      await fetchAndReplace(target, force)
    } catch (error) {
      if (!(error instanceof ProjectLockedError)) throw error
      setQuestion({ kind: 'locked', lock: error.lock, retry: () => void run(() => load(target, true)) })
    }
  }

  async function fetchAndReplace(target: ListedProject, force: boolean) {
    const jukebox = await readJukebox(showReading)
    const local = new Map([...jukebox.tracks, ...jukebox.images].map(item => [item.hash, item.blob]))
    // Une forme d’onde vide marque un décodage raté : on la laisse retenter sa chance.
    const peaks = new Map(jukebox.tracks.flatMap(t => (t.peaks?.length ? [[t.hash, t.peaks] as const] : [])))
    const { project, result } = await withStorage(target.source.id, async storage => {
      // La liste a pu vieillir : c’est la dernière version enregistrée qu’on ouvre.
      const project = (await listProjects(storage)).projects.find(p => p.id === target.project.id)
      if (!project) throw new ProjectError('Ce projet n’existe plus dans la source.')
      // Dès maintenant : la version téléchargée doit rester la dernière jusqu’à l’ouverture.
      await takeProject(storage, project.id, { force })
      const others = ready.filter(s => s.id !== target.source.id).map(s => ({ storage: s.storage, tracks: s.status.library.index.tracks }))
      return { project, result: await fetchProject({ storage, project, local, others, onProgress: showProgress }) }
    })
    const fresh = { source: target.source, project }
    if (result.missing.length > 0) setQuestion({ kind: 'missing', target: fresh, result, peaks })
    else await replaceAndReload(fresh, result, peaks)
  }

  async function replaceAndReload({ source, project }: ListedProject, result: FetchProjectResult, peaks: Map<string, Uint8Array>) {
    setBusy('Ouverture du projet…')
    await withProjectLock(async () => {
      // Délié le temps du remplacement : la synchronisation ne doit pas y voir des changements à envoyer.
      const previous = getCurrentProject()
      setCurrentProject(null)
      try {
        await replaceJukebox(project, result.files, peaks)
      } catch (error) {
        setCurrentProject(previous)
        throw error
      }
      // Le projet quitté est rendu aux autres postes ; au pire, il se libérera seul.
      if (previous && previous.projectId !== project.id) {
        const left = ready.find(s => s.status.library.config.id === previous.libraryId)
        if (left) await releaseProject(left.storage, previous.projectId).catch(() => undefined)
      }
      saveProjectTitle(project.name)
      setCurrentProject({ sourceId: source.id, libraryId: source.status.library.config.id, projectId: project.id, revision: project.revision })
    })
    // Le jukebox se relit au démarrage, comme après un import.
    reloading.current = true
    window.location.reload()
  }

  async function askToOpen(target: ListedProject) {
    await run(async () => {
      const { tracks, images } = await readJukebox(showReading)
      const link = getCurrentProject()
      // Rien à perdre si le jukebox est vide, ou déjà entièrement enregistré dans son projet.
      if (tracks.length + images.length === 0 || (link && !link.pending)) await load(target)
      else setQuestion({ kind: 'replace', target })
    })
  }

  const close = busy ? undefined : onClose

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:p-8" onClick={close}>
        <div
          role="dialog"
          aria-modal
          aria-label="Projets"
          className="w-full max-w-2xl space-y-4 rounded-xl bg-gray-900 p-5 shadow-2xl ring-1 ring-white/10"
          onClick={event => event.stopPropagation()}
        >
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold text-white">Projets</h2>
            {close && (
              <TooltipButton onClick={close} className="ml-auto rounded-md p-1 text-gray-400 transition-colors hover:text-red-400" tooltip="Fermer" aria-label="Fermer">
                <CircleX className="h-5 w-5" />
              </TooltipButton>
            )}
          </div>

          {state.step === 'starting' && (
            <p className="flex items-center gap-2 text-sm text-gray-400">
              <LoaderCircle className="h-4 w-4 animate-spin" /> Ouverture de la bibliothèque…
            </p>
          )}
          {state.step === 'ready' && sources.length === 0 && (
            <p className="rounded-lg bg-gray-800 p-4 text-sm text-gray-300">
              Un projet s’enregistre dans une source de la bibliothèque.{' '}
              <a href={publicUrl('/trackslibrary/')} className="text-purple-300 hover:text-purple-400">
                Brancher une source
              </a>
            </p>
          )}

          {library.notice && (
            <div className="text-sm text-gray-300">
              <Message message={library.notice} tone={library.notice.tone === 'error' ? 'error' : 'normal'} />
            </div>
          )}
          {attention.length > 0 && (
            <ul className="space-y-2">
              {attention.map(source => (
                <TracksLibrarySourceCard
                  key={source.id}
                  source={source}
                  showDefault={false}
                  onReopen={() => library.reopenSource(source.id)}
                  onRefresh={() => library.refreshSource(source.id)}
                  onInitialize={() => library.initializeSource(source.id)}
                  onReset={file => library.resetSourceFile(source.id, file)}
                  onSetDefault={() => library.setDefaultSource(source.id)}
                  onRemove={() => library.removeSource(source.id)}
                  onRemoveMissing={ids => library.removeMissing(source.id, ids)}
                />
              ))}
            </ul>
          )}

          {target && (
            <section className="space-y-2 rounded-lg bg-gray-800 p-4 text-sm text-gray-300">
              <p>
                <span className="font-medium text-white">{currentProjectTitle()}</span>
                {updating ? ` · ${syncStatus?.text ?? 'synchronisé automatiquement'}` : ' · les pistes absentes de la source y seront copiées'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={target.id}
                  disabled={!!busy}
                  onChange={event => setChosenSource(Number(event.target.value))}
                  aria-label="Source où enregistrer"
                  className="min-w-0 flex-1 rounded-lg bg-gray-700 px-2 py-1.5 text-white"
                >
                  {ready.map(source => (
                    <option key={source.id} value={source.id}>
                      {source.label}
                    </option>
                  ))}
                </select>
                <ActionButton tone="primary" disabled={!!busy} onClick={() => void save(target)}>
                  <CloudUpload className="h-4 w-4" />
                  {updating ? 'Enregistrer maintenant' : 'Enregistrer'}
                </ActionButton>
              </div>
            </section>
          )}

          <div role="status" className="text-sm text-gray-300 empty:hidden">
            {busy ? (
              <p className="flex items-center gap-2">
                <LoaderCircle className="h-4 w-4 animate-spin" /> {busy}
              </p>
            ) : (
              message && <Message message={message} tone={message.tone} />
            )}
          </div>

          {(target || listed) && (
            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                Projets enregistrés
                {(opening || !listed) && <LoaderCircle className="h-4 w-4 animate-spin text-gray-400" />}
              </h3>
              {listProblem && <Message message={listProblem} tone="error" />}
              {listed?.length === 0 && <p className="text-sm text-gray-400">Aucun projet pour l’instant.</p>}
              {!!listed?.length && (
                <ul className="divide-y divide-gray-700 rounded-lg bg-gray-800">
                  {listed.map(item => {
                    const { project, source } = item
                    const isCurrent = current?.projectId === project.id && current.libraryId === source.status.library.config.id
                    return (
                      <li key={`${source.id}:${project.id}`} className="flex items-center gap-3 px-3 py-2 text-sm">
                        <FileMusic className="h-4 w-4 shrink-0 text-purple-400" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-white">
                            {project.name}
                            {isCurrent && <span className="ml-2 rounded-md bg-purple-900/60 px-1.5 py-0.5 text-xs font-normal text-purple-200">en cours</span>}
                          </p>
                          <p className="truncate text-xs text-gray-400">
                            {[source.label, plural(project.tracks.length, 'piste'), project.images.length ? plural(project.images.length, 'image') : '', formatDate(project.savedAt)]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        </div>
                        <ActionButton disabled={!!busy} onClick={() => void askToOpen(item)} aria-label={`Ouvrir ${project.name}`}>
                          <FolderOpen className="h-4 w-4" />
                          {isCurrent && syncStatus?.step === 'locked' ? 'Reprendre la main' : isCurrent && syncStatus?.step === 'outdated' ? 'Ouvrir la dernière version' : 'Ouvrir'}
                        </ActionButton>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>

      {question?.kind === 'conflict' && (
        <ConfirmationModal
          message={
            question.reason === 'changed'
              ? `« ${question.current.name} » a été enregistré ailleurs le ${formatDate(question.current.savedAt)}, depuis votre dernière ouverture. Le remplacer effacerait ces changements.`
              : `Un projet « ${question.current.name} » existe déjà dans cette source, enregistré le ${formatDate(question.current.savedAt)}. Le remplacer ?`
          }
          secondaryLabel="Enregistrer à part"
          onSecondary={() => void save(question.source, { asNew: true, thenOpen: question.thenOpen })}
          confirmLabel="Remplacer"
          confirmTone="danger"
          onConfirm={() => void save(question.source, { onto: question.current, thenOpen: question.thenOpen })}
          onCancel={() => setQuestion(null)}
        />
      )}
      {question?.kind === 'replace' && (
        <ConfirmationModal
          message={`Ouvrir « ${question.target.project.name} » remplacera tout le contenu actuel du jukebox. L’enregistrer d’abord ?`}
          secondaryLabel={target && 'Enregistrer puis ouvrir'}
          onSecondary={target && (() => void save(linked ?? target, { thenOpen: question.target }))}
          confirmLabel="Ouvrir sans enregistrer"
          confirmTone="danger"
          onConfirm={() => void run(() => load(question.target))}
          onCancel={() => setQuestion(null)}
        />
      )}
      {question?.kind === 'locked' && (
        <ConfirmationModal
          message={`Ce projet est ouvert sur un autre poste (${question.lock.label}), actif le ${formatDate(new Date(question.lock.at).toISOString())}. Prendre la main le passera en lecture seule là-bas ; ses changements pas encore envoyés resteront sur ce poste-là.`}
          secondaryLabel={question.saveApart && 'Enregistrer à part'}
          onSecondary={question.saveApart}
          confirmLabel="Prendre la main"
          confirmTone="danger"
          onConfirm={question.retry}
          onCancel={() => setQuestion(null)}
        />
      )}
      {question?.kind === 'missing' && (
        <ConfirmationModal
          message={`${plural(question.result.missing.length, 'élément introuvable', 'éléments introuvables')} : ${question.result.missing.slice(0, 5).join(', ')}${
            question.result.missing.length > 5 ? '…' : ''
          }. Ouvrir sans ? Si vous réenregistrez ensuite le projet, ils en disparaîtront.`}
          confirmLabel="Ouvrir quand même"
          onConfirm={() => void run(() => replaceAndReload(question.target, question.result, question.peaks))}
          onCancel={() => setQuestion(null)}
        />
      )}
    </>
  )
}

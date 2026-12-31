'use client'

import { useEffect, useState, type ChangeEvent } from 'react'
import { CircleX, LoaderCircle } from 'lucide-react'
import { useLibraryPrefs } from '@/hooks/useLibraryPrefs'
import { DB_GetTracksSources } from '@/persistance/TracksSourceService'
import {
  clearLibrary,
  exportLibrary,
  exportSharedArchive,
  importLibrary,
  sanitizeName,
} from '@/persistance/ImportExportService'
import {
  DEFAULT_PROJECT_TITLE,
  currentProjectTitle,
  saveProjectTitle,
  titleFromFileName,
} from '@/lib/projectTitle'
import { forgetCurrentProject } from '@/lib/currentProject'
import ConfirmationModal from './ConfirmationModal'
import { LAYOUT_WIDTH_CHOICES, useDisplayPrefs } from '@/hooks/useDisplayPrefs'

interface SettingsModalProps {
  isOpen: boolean
  onClose: () => void
}

/** Interrupteur libellé, pour les préférences d'affichage. */
function Switch({
  label,
  badge,
  checked,
  disabled = false,
  title,
  onChange,
}: {
  label: string
  /** Petite étiquette à côté du libellé, pour qualifier l’option. */
  badge?: string
  checked: boolean
  /** Grisé, avec `title` pour dire pourquoi. */
  disabled?: boolean
  title?: string
  onChange: (checked: boolean) => void
}) {
  return (
    <label
      title={title}
      className={`flex items-center justify-between gap-3 text-sm text-gray-200 ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
    >
      <span className="flex items-center gap-2">
        {label}
        {badge && (
          <span className="rounded-full border border-amber-500 bg-amber-500/20 px-2 py-0.5 text-xs font-medium text-gray-200">
            {badge}
          </span>
        )}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
          checked ? 'bg-purple-600' : 'bg-gray-600'
        }`}
      >
        <span
          className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-4' : ''
          }`}
        />
      </button>
    </label>
  )
}

/** Déclenche le téléchargement d'un blob sous le nom donné. */
function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  URL.revokeObjectURL(url)
}

export default function SettingsModal({ isOpen, onClose }: SettingsModalProps) {
  // Fichier sélectionné pour l'import
  const [toImport, setToImport] = useState<File | null>(null)
  const [showImportConfirmation, setShowImportConfirmation] = useState(false)
  const [showClearConfirmation, setShowClearConfirmation] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { layoutWidth, setLayoutWidth, lightMode, setLightMode } = useDisplayPrefs()
  const { libraryEnabled, setLibraryEnabled, offerToLibrary, setOfferToLibrary } = useLibraryPrefs()
  // Y a-t-il au moins une source branchée ? Lu à l'ouverture de la modale.
  const [hasSources, setHasSources] = useState(false)
  useEffect(() => {
    if (!isOpen) return
    let alive = true
    DB_GetTracksSources()
      .then(rows => alive && setHasSources(rows.length > 0))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [isOpen])

  // Génère l'archive et déclenche le téléchargement
  async function triggerExport() {
    setErrorMessage(null)
    setBusy(true)
    try {
      // Le titre du projet voyage par le nom du fichier : il sera relu à l'import.
      const title = sanitizeName(currentProjectTitle(), DEFAULT_PROJECT_TITLE)
      download(await exportLibrary(), `${title}.mjs`)
    } catch (e) {
      setErrorMessage("Erreur lors de l'export : " + ((e as Error)?.message || 'inconnue'))
    } finally {
      setBusy(false)
    }
  }

  // Archive lisible par n'importe qui : les fichiers audio, rangés par playlist
  async function triggerSharedExport() {
    setErrorMessage(null)
    setBusy(true)
    try {
      download(await exportSharedArchive(), 'mjscreen-partage.zip')
    } catch (e) {
      setErrorMessage("Erreur lors de l'export : " + ((e as Error)?.message || 'inconnue'))
    } finally {
      setBusy(false)
    }
  }

  // Stocke le fichier choisi pour importation
  function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    setErrorMessage(null)
    const file = event.target.files?.[0]
    if (file) {
      setToImport(file)
      setShowImportConfirmation(true)
    }
  }

  // Applique l'import et recharge la page
  async function confirmImport() {
    if (!toImport) return
    setErrorMessage(null)
    try {
      setShowImportConfirmation(false)
      // Avant l'import, pour que la synchronisation n'envoie pas ce contenu dans l'ancien projet.
      forgetCurrentProject()
      await importLibrary(toImport)
      // Le nom du fichier redevient le titre du projet — y compris pour les
      // anciennes archives `library.mjszip`, dont l'extension est simplement ôtée.
      saveProjectTitle(titleFromFileName(toImport.name))
      setToImport(null)
      onClose()
      window.location.reload()
    } catch (e) {
      setErrorMessage("Erreur lors de l'import : " + ((e as Error)?.message || 'inconnue'))
    }
  }

  async function confirmClear() {
    setErrorMessage(null)
    setShowClearConfirmation(false)
    try {
      // Avant le vidage, pour que la synchronisation ne vide pas aussi le projet enregistré.
      forgetCurrentProject()
      await clearLibrary()
      // Bibliothèque vide = projet neuf : le titre repart sur sa valeur par
      // défaut (une valeur vide y retombe). « Sauvegarder puis vider » exporte
      // avant d'arriver ici, le fichier garde donc l'ancien titre.
      saveProjectTitle('')
      onClose()
      window.location.reload()
    } catch (e) {
      setErrorMessage('Erreur lors du vidage : ' + ((e as Error)?.message || 'inconnue'))
    }
  }

  /** Sauvegarde d'abord, vide ensuite — la porte de sortie sûre. */
  async function backupThenClear() {
    setShowClearConfirmation(false)
    await triggerExport()
    // Le téléchargement est lancé par un clic synthétique : on laisse au
    // navigateur le temps de s'en saisir avant de recharger la page.
    window.setTimeout(() => void confirmClear(), 1500)
  }

  return (
    <div className="relative">
      {/* Fenêtre modale contenant les options */}
      {isOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50">
          <div className="w-80 max-w-[90vw] rounded-lg bg-gray-800 p-6">
            <div className="flex items-center justify-between">
              <h3 className="mb-4 text-lg font-bold text-purple-300">Paramétrage</h3>
              <button
                className="mb-4 rounded px-3 py-2 text-white transition-colors hover:text-red-400"
                onClick={onClose}
              >
                <CircleX />
              </button>
            </div>

            {/* Préférences d'affichage des cartes — cookie, pas base de données.
                Le trait les sépare des actions sur la bibliothèque, d'une autre
                nature : elles écrivent en base, voire l'effacent. */}
            <div className="mb-5 flex flex-col gap-2 border-b border-gray-700 pb-5">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
                Affichage
              </p>
              <Switch label="Mode clair" checked={lightMode} onChange={setLightMode} />
              <label className="flex items-center justify-between gap-3 text-sm text-gray-200">
                <span>Largeur maximale</span>
                <select
                  value={layoutWidth}
                  onChange={event => setLayoutWidth(event.target.value)}
                  className="rounded bg-gray-700 px-2 py-1 text-sm text-white"
                >
                  {LAYOUT_WIDTH_CHOICES.map(choice => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Bibliothèque de pistes, expérimentale : à activer d'abord. Proposer d'y ranger
                les imports n'a de sens qu'avec une source branchée : sinon l'option reste
                grisée, et dit pourquoi. */}
            <div className="mb-5 flex flex-col gap-2 border-b border-gray-700 pb-5">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
                Bibliothèque de pistes
              </p>
              <Switch
                label="Activer"
                badge="Expérimental"
                checked={libraryEnabled}
                title="Affiche l’onglet Bibliothèque, et permet d’y choisir une piste avec le « + » du jukebox"
                onChange={setLibraryEnabled}
              />
              <p className="text-xs text-gray-400">
                Fonction en cours de développement : elle peut être incomplète ou changer.
              </p>
              {libraryEnabled && (
                <Switch
                  label="Proposer d'y ranger les pistes importées"
                  checked={offerToLibrary && hasSources}
                  disabled={!hasSources}
                  title={hasSources ? 'À chaque import dans le jukebox, propose d’ajouter la piste à la bibliothèque si elle n’y est pas déjà' : 'Branchez d’abord une source dans la page Bibliothèque'}
                  onChange={setOfferToLibrary}
                />
              )}
            </div>

            <div className="flex flex-col gap-3">
              {/* Lance l'export de la bibliothèque */}
              <button
                onClick={triggerExport}
                disabled={busy}
                className="flex items-center justify-center gap-2 rounded bg-purple-600 px-3 py-2 text-on-accent
                  transition-colors hover:bg-purple-500 disabled:opacity-50"
              >
                {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                Exporter
              </button>

              {/* Sélecteur de fichier pour l'import */}
              <label className="cursor-pointer rounded bg-purple-600 px-3 py-2 text-center text-on-accent transition-colors hover:bg-purple-500">
                Importer
                <input type="file" className="hidden" onChange={onFileChange} />
              </label>

              <button
                onClick={triggerSharedExport}
                disabled={busy}
                className="flex items-center justify-center gap-2 rounded bg-purple-600 px-3 py-2 text-on-accent
                  transition-colors hover:bg-purple-500 disabled:opacity-50"
              >
                {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                Exporter pour partage
              </button>
              <p className="-mt-2 text-xs text-gray-400">
                Les fichiers audio et les images, rangés dans un dossier par playlist.
                Lisible sans l’application.
              </p>

              <button
                onClick={() => setShowClearConfirmation(true)}
                disabled={busy}
                className="mt-2 rounded border border-red-700 px-3 py-2 text-red-400 transition-colors
                  hover:bg-red-700 hover:text-on-accent disabled:opacity-50"
              >
                Vider la bibliothèque
              </button>
            </div>

            {/* Affichage d'une erreur */}
            {errorMessage && (
              <p className="mt-4 rounded border border-red-500 bg-red-900/30 px-3 py-2 text-sm text-red-400">
                {errorMessage}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Modale de confirmation avant l'import */}
      {showImportConfirmation && (
        <ConfirmationModal
          message="Importer ce fichier écrasera tout le travail en cours. Continuer ?"
          onConfirm={confirmImport}
          onCancel={() => setShowImportConfirmation(false)}
        />
      )}

      {/* Vidage : on propose la sauvegarde avant, la perte étant irréversible */}
      {showClearConfirmation && (
        <ConfirmationModal
          message="Toute la bibliothèque va être effacée : playlists, pistes et images. C’est irréversible. Voulez-vous sauvegarder d’abord ?"
          secondaryLabel="Sauvegarder puis vider"
          onSecondary={() => void backupThenClear()}
          confirmLabel="Vider sans sauvegarder"
          confirmTone="danger"
          onConfirm={() => void confirmClear()}
          onCancel={() => setShowClearConfirmation(false)}
        />
      )}
    </div>
  )
}

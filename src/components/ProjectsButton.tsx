'use client'

import { CloudAlert, CloudCheck, CloudOff, CloudUpload, FolderKanban, LoaderCircle, Lock, type LucideIcon } from 'lucide-react'
import type { ProjectSyncStatus } from '@/hooks/useProjectSync'
import TooltipButton from './TooltipButton'

const LOOKS: Record<ProjectSyncStatus['step'], { icon: LucideIcon; color: string; quiet?: boolean }> = {
  synced: { icon: CloudCheck, color: 'text-green-400', quiet: true },
  waiting: { icon: CloudUpload, color: 'text-gray-300', quiet: true },
  saving: { icon: LoaderCircle, color: 'animate-spin text-gray-300', quiet: true },
  offline: { icon: CloudOff, color: 'text-amber-400' },
  disconnected: { icon: CloudOff, color: 'text-amber-400' },
  locked: { icon: Lock, color: 'text-amber-400' },
  outdated: { icon: CloudAlert, color: 'text-amber-400' },
  conflict: { icon: CloudAlert, color: 'text-red-400' },
  error: { icon: CloudAlert, color: 'text-red-400' },
}

/** Ouvre les projets et dit où en est leur synchronisation ; le texte n’apparaît que s’il y a quelque chose à savoir. */
export default function ProjectsButton({ status, onClick }: { status: ProjectSyncStatus | null; onClick: () => void }) {
  const look = status && LOOKS[status.step]
  const Icon = look?.icon ?? FolderKanban
  return (
    <TooltipButton
      onClick={onClick}
      tooltip={status ? `Projets · ${status.text}` : 'Projets : enregistrer dans la bibliothèque, ou en ouvrir un'}
      aria-label={status ? `Projets, ${status.text}` : 'Projets'}
      className="flex items-center gap-2 rounded-lg bg-gray-800 p-2 text-sm text-gray-300 transition-colors hover:bg-gray-700 hover:text-white"
    >
      <Icon className={`h-5 w-5 shrink-0 ${look?.color ?? ''}`} />
      {status && !look?.quiet && <span className="hidden max-w-56 truncate lg:inline">{status.text}</span>}
    </TooltipButton>
  )
}

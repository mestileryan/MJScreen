'use client'

import { Lock } from 'lucide-react'
import type { ProjectSyncStatus } from '@/hooks/useProjectSync'
import { ActionButton } from './TracksLibraryUi'

/** Dit pourquoi le jukebox est en lecture seule, et comment en sortir. */
export default function ProjectReadOnlyBanner({ status, onOpenProjects }: { status: ProjectSyncStatus | null; onOpenProjects: () => void }) {
  if (status?.step !== 'locked' && status?.step !== 'outdated') return null
  return (
    <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-amber-500 bg-amber-500/10 px-4 py-2 text-sm text-gray-200">
      <Lock className="h-4 w-4 shrink-0 text-amber-400" />
      <p className="min-w-0 flex-1">
        {status.text}. Vous pouvez lancer les pistes, mais pas modifier le projet.
      </p>
      <ActionButton onClick={onOpenProjects}>{status.step === 'locked' ? 'Reprendre la main…' : 'Ouvrir la dernière version…'}</ActionButton>
    </div>
  )
}

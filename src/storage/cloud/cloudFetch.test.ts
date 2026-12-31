import { expect, it } from 'vitest'
import { storageErrorFromResponse } from './cloudFetch'

const refusal = (status: number, error: object) => storageErrorFromResponse(new Response(JSON.stringify({ error }), { status }), 'a')

it('un accès refusé porte la raison donnée par le service', async () => {
  const error = await refusal(403, { message: 'Google Drive API has not been used in project 1' })
  expect(error.code).toBe('permission-denied')
  expect(error.message).toContain('Google Drive API has not been used')
})

it('un quota dépassé n’est pas pris pour un accès refusé', async () => {
  expect((await refusal(403, { message: 'Limit', errors: [{ reason: 'userRateLimitExceeded' }] })).code).toBe('unknown')
})

it('une réponse illisible reste signalée avec son statut', async () => {
  const error = await storageErrorFromResponse(new Response('<html>', { status: 401 }), 'a')
  expect(error.message).toBe('Accès refusé par le service (401).')
})

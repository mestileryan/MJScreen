const KEY = 'mjscreen.device'

/** Identifiant de ce navigateur, tiré au sort à la première demande. Commun à ses onglets. */
export function deviceId(): string {
  const known = window.localStorage.getItem(KEY)
  if (known) return known
  const id = crypto.randomUUID()
  window.localStorage.setItem(KEY, id)
  return id
}

/** « Chrome sur Windows » : de quoi reconnaître le poste. Un site n’a pas accès au nom de l’ordinateur. */
export function deviceLabel(userAgent = navigator.userAgent): string {
  const find = (names: [RegExp, string][], fallback: string) => names.find(([pattern]) => pattern.test(userAgent))?.[1] ?? fallback
  const browser = find([[/Edg/, 'Edge'], [/OPR/, 'Opera'], [/Firefox/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']], 'Navigateur')
  const system = find([[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS/, 'macOS'], [/Linux/, 'Linux']], 'un autre système')
  return `${browser} sur ${system}`
}

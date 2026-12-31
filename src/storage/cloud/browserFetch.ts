/**
 * Le `fetch` du navigateur, utilisable comme propriété d’un objet. Le `fetch` natif exige
 * d’être appelé sur `window` : rangé tel quel dans `this.fetchFn`, il échoue avec
 * « Illegal invocation ». Node ne l’exige pas, d’où un test dédié.
 */
export const browserFetch: typeof fetch = (input, init) => fetch(input, init)

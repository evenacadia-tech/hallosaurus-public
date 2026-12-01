import { db } from './supabase.js'

// Personal key: the chat is only reachable through the hallo_* functions,
// which check this key and derive the sender name from it.
export const identity = { key: null, name: null }

export async function whoAmI(key) {
  const { data, error } = await db.rpc('hallo_wer', { p_schluessel: key })
  if (error || !data?.length) return null
  return data[0]
}

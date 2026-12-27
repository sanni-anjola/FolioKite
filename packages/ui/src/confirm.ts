let asking = false

/**
 * Always await the answer. The desktop app replaces window.confirm with a
 * native dialog that returns a promise, which is truthy even for Cancel.
 */
export async function confirmDiscard(text: string): Promise<boolean> {
  if (asking) return false
  asking = true
  try {
    return await confirm(text + ' Your original PDF will stay unchanged.')
  } finally {
    asking = false
  }
}

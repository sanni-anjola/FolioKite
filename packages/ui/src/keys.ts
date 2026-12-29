export const mac = /Mac|iPhone|iPad/.test(navigator.platform)
export const mod = mac ? '⌘' : 'Ctrl'

/** Single letters can get in the way of speech input, so people can turn them off. */
export const letters = {
  get on() {
    return localStorage.letters !== 'off'
  },
  set on(value: boolean) {
    localStorage.letters = value ? 'on' : 'off'
  },
}

/** A tooltip that also names the key. */
export const hint = (text: string, key: string) => text + ' (' + key + ')'

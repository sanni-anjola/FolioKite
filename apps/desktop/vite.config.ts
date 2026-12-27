import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'
import { cpSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Ship PDF.js auxiliary resources locally, including offline font fallbacks.
const root = fileURLToPath(
  new URL('../../packages/client/node_modules/pdfjs-dist/', import.meta.url),
)
for (const asset of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  cpSync(root + asset, 'public/pdfjs/' + asset, { recursive: true })
}
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: 'localhost',
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: { target: 'es2022' },
})

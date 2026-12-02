import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const ui = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The web UI builds into dist/ui, which the app serves at / (src/server/app.ts) and the package ships.
// ui/public (the manifest and icons) is copied there unchanged.
export default defineConfig({
  root: ui('.'),
  plugins: [react()],
  build: {
    outDir: ui('../dist/ui'),
    emptyOutDir: true,
    // The page's policy allows no data: URLs, so every asset is a file.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { index: ui('index.html'), sw: ui('src/sw.ts') },
      // The service worker keeps one name, /sw.js, so a new build updates the registered worker;
      // everything else is hashed under assets/.
      output: { entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
    },
  },
})

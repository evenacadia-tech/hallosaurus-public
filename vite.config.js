import { resolve } from 'path'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  // Rust files and build artefacts do not participate in Vite's reload cycle.
  server: { watch: { ignored: ['**/src-tauri/**'] } },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        editor: resolve(__dirname, 'editor.html'),
      },
    },
  },
})

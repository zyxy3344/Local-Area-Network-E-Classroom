import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const sharedSrc = resolve(__dirname, '../shared/src')

const alias = {
  '@lanclass/shared/node': resolve(sharedSrc, 'node/index.ts'),
  '@lanclass/shared': resolve(sharedSrc, 'index.ts'),
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: { alias },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          broadcast: resolve(__dirname, 'src/renderer/broadcast.html'),
          lock: resolve(__dirname, 'src/renderer/lock.html'),
          unlock: resolve(__dirname, 'src/renderer/unlock.html'),
          capture: resolve(__dirname, 'src/renderer/capture.html'),
        },
      },
    },
  },
})

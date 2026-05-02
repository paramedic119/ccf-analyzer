import { defineConfig } from 'vite'

export default defineConfig({
  base: './', // GitHub Pages用
  build: {
    outDir: 'dist',
  }
})

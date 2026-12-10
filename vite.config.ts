import { defineConfig } from 'vite';

export default defineConfig({
  // GitHub Pages project site: https://inescz-cyber.github.io/giwa-launchpad/
  base: '/giwa-launchpad/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
});

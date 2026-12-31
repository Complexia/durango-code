import { defineConfig } from 'vite';
import { exitWithForge } from './scripts/exit-with-forge.mjs';

exitWithForge();

// https://vitejs.dev/config
export default defineConfig({
  build: {
    target: 'node24',
  },
});

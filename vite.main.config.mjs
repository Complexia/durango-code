import { defineConfig } from 'vite';
import windowsSigning from './scripts/windows-signing.cjs';

// https://vitejs.dev/config
export default defineConfig({
  // The release notes scripts/deploy.mjs collected for this build (a JSON
  // array of strings), shown in "What's new". Empty in development.
  define: {
    __DURANGO_WINDOWS_PUBLISHER__: JSON.stringify(
      process.env.DURANGO_SIGN_WINDOWS === '1' ? windowsSigning.windowsPublisher() : null,
    ),
    __DURANGO_RELEASE_NOTES__: JSON.stringify(process.env.DURANGO_RELEASE_NOTES ?? '[]'),
  },
  build: {
    rollupOptions: {
      // node-pty is a native module (prebuilt .node + spawn-helper binary);
      // it must stay external so it resolves from node_modules at runtime
      // instead of being bundled into the main-process bundle. Packaging
      // copies it in via the packageAfterCopy hook in forge.config.js.
      // libheif-js (LGPL WebAssembly HEIC decoder) is also copied separately
      // in forge.config.js and loaded at runtime via createRequire, so keep it
      // external rather than inlining it into main.js.
      // node:sqlite is a builtin the forge vite plugin's externals list
      // predates; without this the dev build stubs it out and fails.
      external: ['node-pty', 'node:sqlite', 'libheif-js', 'libheif-js/wasm-bundle'],
    },
  },
});

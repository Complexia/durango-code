// Thin Electron main bootstrap: pins internal app identity, enables Node's
// built-in V8 bytecode compile cache, and loads the bundled main entry so the
// main bundle itself benefits from cached compilation on subsequent launches.
import './main/pin-app-identity.js';
import { app } from 'electron';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enableMainCompileCache } from './main/compile-cache.js';

enableMainCompileCache({ app });

const entryFile = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
const mainRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
mainRequire(path.join(path.dirname(entryFile), 'main.cjs'));

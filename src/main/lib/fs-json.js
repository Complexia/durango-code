/**
 * Shared JSON file read/write micro-utilities built on `atomic-write.js`.
 * Pure Node ESM — zero external dependencies.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { writeFileAtomic, writeFileAtomicSync } from '../atomic-write.js';

/**
 * Read and parse a JSON file asynchronously.
 * Returns `fallback` if the file does not exist (ENOENT) or, unless
 * `throwOnError` is true, if reading/parsing fails.
 */
export const readJson = async (filePath, fallback = null, { throwOnError = false } = {}) => {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (!throwOnError || error?.code === 'ENOENT') return fallback;
    throw error;
  }
};

/**
 * Synchronous variant of `readJson`.
 */
export const readJsonSync = (filePath, fallback = null, { throwOnError = false } = {}) => {
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (!throwOnError || error?.code === 'ENOENT') return fallback;
    throw error;
  }
};

/**
 * Serialize `value` as JSON and write it atomically to `filePath`.
 */
export const writeJsonAtomic = async (
  filePath,
  value,
  { indent = 2, trailingNewline = true, mode, durable = false } = {}
) => {
  const serialized = `${JSON.stringify(value, null, indent)}${trailingNewline ? '\n' : ''}`;
  await writeFileAtomic(filePath, serialized, { encoding: 'utf8', mode, durable });
};

/**
 * Synchronous variant of `writeJsonAtomic`.
 */
export const writeJsonAtomicSync = (
  filePath,
  value,
  { indent = 2, trailingNewline = true, mode, durable = false } = {}
) => {
  const serialized = `${JSON.stringify(value, null, indent)}${trailingNewline ? '\n' : ''}`;
  writeFileAtomicSync(filePath, serialized, { encoding: 'utf8', mode, durable });
};

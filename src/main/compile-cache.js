import moduleApi from 'node:module';
import path from 'node:path';
import { devUserDataPath } from './app-identity.js';

export const resolveCompileCacheDir = ({
  app,
  isPackaged = app?.isPackaged === true,
  userData = app?.getPath?.('userData'),
  env = process.env,
} = {}) => {
  if (env?.ORION_DISABLE_COMPILE_CACHE === '1') return null;
  if (!userData || typeof userData !== 'string') return null;
  const baseDir = isPackaged
    ? userData
    : env?.ORION_DEV_USER_DATA
      ? path.resolve(env.ORION_DEV_USER_DATA)
      : devUserDataPath(userData);
  return path.join(baseDir, 'v8-compile-cache');
};

export const enableMainCompileCache = ({
  enableCompileCache = moduleApi.enableCompileCache,
  ...options
} = {}) => {
  if (typeof enableCompileCache !== 'function') return null;
  const cacheDir = resolveCompileCacheDir(options);
  if (!cacheDir) return null;
  try {
    return enableCompileCache(cacheDir);
  } catch {
    return null;
  }
};

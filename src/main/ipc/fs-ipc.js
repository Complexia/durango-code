import { createEditorFile, editorDraftStorage, listGitEditorRelativePaths, readEditorFile, writeEditorFile } from '../editor-files.js';
import { isPreviewFilePath, MAX_WATCHED_EDITOR_FILES } from '../../app/codeFiles.ts';
import { app, BrowserWindow, clipboard, ipcMain, dialog, Menu, nativeImage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, watch as watchFsPath } from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { readTurnDiff } from '../turn-diffs.js';
import { browseDirectories, resolveProjectDirectory } from '../project-browse.js';
import { findProjectIcon } from '../project-icon.js';
import { resolveAttachmentMimeType } from '../acp-prompt-blocks.js';
import { SUPPORTED_IMAGE_MIME_TYPES, validateImageBuffer } from '../image-validation.js';
import { commandSucceeds, commitMessageForEntries, getCurrentGitBranch, getGitRoot, getGitStateForPath, getGitStatusMap, invalidateTreeGitStatusCache, readGitStatusEntries, validateNewBranchName } from '../git-utils.js';
import { preserveReplyImages } from '../attachment-protocol.js';
import { ensureMediaExtension, sanitizeAttachmentName } from '../media.js';
import { convertHeicToJpeg, isHeicInput, jpegNameForHeic } from '../heic.js';
import { getAttachmentDirectoryPath, getNoProjectDirectoryPath } from '../paths.js';
import { execFileAsync, launchPathInTerminal } from '../shell-env.js';
import { linkedFileCandidates } from '../linked-navigation.js';
import { previewLinkedFile, previewWebLink } from '../link-preview.js';
import { describeGitPushFailure, gitPushWasAlreadyUpToDate } from '../source-control.js';

export function registerFsIpc({
  hiddenSystemDirectories,
  readRepositorySession,
  pushOrionSourceControl,
  runOneShotForModelId,
  getRemoteAttachmentCacheDir,
  resolveRemoteMedia,
}) {
  // Open directory picker
  ipcMain.handle('dialog:openDirectory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Open Project Folder',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // The project picker's "Add project" view browses folders from its search field.
  ipcMain.handle('fs:browseDirectories', (_event, requestedPath) => browseDirectories(requestedPath));
  ipcMain.handle('fs:resolveProjectDirectory', (_event, inputPath, options) =>
    resolveProjectDirectory(inputPath, { create: options?.create === true })
  );
  ipcMain.handle('fs:checkDirectoriesExist', async (_event, rawPaths) => {
    const paths = Array.isArray(rawPaths)
      ? [...new Set(rawPaths.filter((p) => typeof p === 'string' && p.trim()))].slice(0, 200)
      : [];
    const entries = await Promise.all(
      paths.map(async (dirPath) => {
        try {
          const stat = await fs.stat(dirPath);
          return [dirPath, stat.isDirectory()];
        } catch {
          return [dirPath, false];
        }
      })
    );
    return Object.fromEntries(entries);
  });

  // Agents started without a project run in an Orion-owned scratch directory.
  ipcMain.handle('app:getNoProjectDir', async () => {
    const dir = getNoProjectDirectoryPath();
    await fs.mkdir(dir, { recursive: true });
    return dir;
  });

  // Read directory (returns files + dirs info for tree)
  ipcMain.handle('fs:readDirectory', async (_event, dirPath) => {
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      const { directStatuses, aggregateStatuses } = await getGitStatusMap(dirPath);
      const items = entries
        .filter((entry) => !(entry.isDirectory() && hiddenSystemDirectories.has(entry.name)))
        .map((entry) => {
          const fullPath = path.join(dirPath, entry.name);
          const directStatus = directStatuses.get(fullPath);
          const aggregateStatus = aggregateStatuses.get(fullPath);
          const status = directStatus ?? aggregateStatus ?? null;

          return {
            name: entry.name,
            path: fullPath,
            isDirectory: entry.isDirectory(),
            gitStatus: status?.kind ?? null,
            gitStatusLabel: status?.label ?? null,
            hasChildGitStatus: !directStatus && Boolean(aggregateStatus),
          };
        });
      // Sort: folders first then files, alpha
      items.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return items;
    } catch (err) {
      console.error('readDirectory error', err);
      return [];
    }
  });

  const QUICK_OPEN_IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    '.next',
    '.vite',
    '.turbo',
    '.cache',
    '.durango',
    'dist',
    'out',
    'target',
    '__pycache__',
    '.venv',
    'venv',
  ]);

  // Fast bounded recursive workspace file list for @file mentions and Cmd+P quick-open.
  // Returns compact `{ root, relativePaths, sep, incomplete }` so Electron IPC
  // clones a flat string[] instead of up to 200K entry objects.
  ipcMain.handle('fs:listFiles', async (_event, rootPath, options = {}) => {
    try {
      if (!rootPath || typeof rootPath !== 'string') return { root: '', relativePaths: [], sep: path.sep, incomplete: true };
      let incomplete = false;
      try {
        return await listGitEditorRelativePaths(rootPath, options, execFileAsync);
      } catch (error) {
        // Non-Git workspace, unavailable Git, or a repository too large to buffer.
        incomplete = error.code !== 128 && error.code !== 'ENOENT';
      }
      const maxFiles = Math.min(Math.max(Number(options?.maxFiles) || 5000, 1), 10000);
      const maxDepth = Math.min(Math.max(Number(options?.maxDepth) || 10, 1), 16);
      const relativePaths = [];
      const queue = [{ dir: rootPath, relPrefix: '', depth: 0 }];

      while (queue.length > 0 && relativePaths.length < maxFiles) {
        const { dir, relPrefix, depth } = queue.shift();
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          incomplete = true;
          continue;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const name = entry.name;
          if (entry.isDirectory()) {
            if (
              !hiddenSystemDirectories.has(name) &&
              !QUICK_OPEN_IGNORED_DIRS.has(name)
            ) {
              if (depth >= maxDepth) {
                incomplete = true;
                continue;
              }
              queue.push({
                dir: path.join(dir, name),
                relPrefix: relPrefix ? `${relPrefix}/${name}` : name,
                depth: depth + 1,
              });
            }
          } else if (entry.isFile()) {
            relativePaths.push(relPrefix ? `${relPrefix}/${name}` : name);
            if (relativePaths.length >= maxFiles) break;
          }
        }
      }
      return { root: rootPath, relativePaths, sep: path.sep, incomplete: incomplete || relativePaths.length >= maxFiles };
    } catch (err) {
      console.error('listFiles error', err);
      return { root: typeof rootPath === 'string' ? rootPath : '', relativePaths: [], sep: path.sep, incomplete: true };
    }
  });

  // Read file content
  ipcMain.handle('fs:readFile', async (_event, filePath) => {
    try {
      const result = await readEditorFile(filePath);
      return result.preview ? '' : result.content;
    } catch (e) {
      console.error('readFile error', e);
      return '';
    }
  });

  // Watcher refreshes must distinguish a genuinely empty file from a failed
  // read. Keep the legacy readFile contract for existing callers, and expose a
  // result-bearing variant for external-change reconciliation.
  ipcMain.handle('fs:readFileResult', async (_event, filePath) => {
    try {
      return { ok: true, ...await readEditorFile(filePath) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  });

  ipcMain.handle('fs:readTurnDiff', (_event, input) => readTurnDiff(input));

  // Watch the small set of open files by attaching native `fs.watch` to their
  // unique parent directories (filtering by basename and stat-checking only the
  // affected file so atomic editor/agent rename-saves work reliably without
  // polling every file every 350ms). Only directories where `fs.watch` fails
  // fall back to slower async `fs.stat` polling, which slows when hidden and
  // pauses on system suspend.
  const openFileWatchersByRenderer = new Map();
  const OPEN_FILE_EVENT_DEBOUNCE_MS = 40;
  const OPEN_FILE_FALLBACK_VISIBLE_MS = 2_000;
  const OPEN_FILE_FALLBACK_HIDDEN_MS = 10_000;
  const OPEN_FILE_CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
  let openFileWatchersSuspended = false;

  const normalizeWatchedBasename = (name) =>
    OPEN_FILE_CASE_INSENSITIVE ? String(name).toLowerCase() : String(name);

  const readWatchedFileStat = async (filePath) => {
    try {
      const stat = await fs.stat(filePath);
      return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
    } catch {
      return { exists: false, mtimeMs: null, size: 0, ino: 0 };
    }
  };

  const watchedStatEqual = (a, b) =>
    Boolean(a) &&
    Boolean(b) &&
    a.exists === b.exists &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    a.ino === b.ino;

  const isRendererWindowVisible = (webContents) => {
    if (!webContents || webContents.isDestroyed()) return false;
    const win = BrowserWindow.fromWebContents(webContents);
    if (!win || win.isDestroyed()) return false;
    return win.isVisible() && !win.isMinimized();
  };

  const scheduleFallbackPollForRecord = (record) => {
    if (record.fallbackTimer) {
      clearTimeout(record.fallbackTimer);
      record.fallbackTimer = null;
    }
    if (record.disposed || openFileWatchersSuspended || record.fallbackFiles.size === 0) return;
    const delay = isRendererWindowVisible(record.webContents)
      ? OPEN_FILE_FALLBACK_VISIBLE_MS
      : OPEN_FILE_FALLBACK_HIDDEN_MS;
    record.fallbackTimer = setTimeout(() => {
      record.fallbackTimer = null;
      if (record.disposed || openFileWatchersSuspended || record.fallbackFiles.size === 0) return;
      void (async () => {
        for (const filePath of [...record.fallbackFiles]) {
          if (record.disposed || openFileWatchersSuspended) return;
          await checkWatchedFile(record, filePath);
        }
        scheduleFallbackPollForRecord(record);
      })();
    }, delay);
    record.fallbackTimer.unref?.();
  };

  const setOpenFileWatchersSuspended = (suspended) => {
    if (openFileWatchersSuspended === suspended) return;
    openFileWatchersSuspended = suspended;
    for (const record of openFileWatchersByRenderer.values()) {
      scheduleFallbackPollForRecord(record);
    }
  };

  const checkWatchedFile = async (record, filePath) => {
    const entry = record.files.get(filePath);
    if (!entry || record.disposed || record.webContents.isDestroyed()) return;
    if (entry.checking) {
      entry.recheck = true;
      return;
    }
    entry.checking = true;
    try {
      do {
        entry.recheck = false;
        const next = await readWatchedFileStat(filePath);
        if (record.disposed || record.files.get(filePath) !== entry || record.webContents.isDestroyed()) return;
        const previous = entry.stat;
        entry.stat = next;
        if (previous && !watchedStatEqual(previous, next)) {
          record.webContents.send('fs:fileChanged', {
            path: filePath,
            exists: next.exists,
            mtimeMs: next.exists ? next.mtimeMs : null,
          });
        }
      } while (entry.recheck);
    } finally {
      entry.checking = false;
    }
  };

  const scheduleWatchedFileCheck = (record, filePath) => {
    const entry = record.files.get(filePath);
    if (!entry || record.disposed) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null;
      void checkWatchedFile(record, filePath);
    }, OPEN_FILE_EVENT_DEBOUNCE_MS);
    entry.debounceTimer.unref?.();
  };

  const demoteWatchedDirToFallback = (record, dirPath) => {
    const dirEntry = record.dirWatchers.get(dirPath);
    if (!dirEntry) return;
    if (dirEntry.watcher) {
      try {
        dirEntry.watcher.close();
      } catch {}
      dirEntry.watcher = null;
    }
    dirEntry.failed = true;
    for (const paths of dirEntry.files.values()) {
      for (const filePath of paths) {
        record.fallbackFiles.add(filePath);
      }
    }
    scheduleFallbackPollForRecord(record);
  };

  const ensureWatchedDir = (record, dirPath) => {
    let dirEntry = record.dirWatchers.get(dirPath);
    if (dirEntry) return dirEntry;
    dirEntry = { watcher: null, files: new Map(), failed: false };
    record.dirWatchers.set(dirPath, dirEntry);
    try {
      const watcher = watchFsPath(dirPath, { persistent: false }, (_eventType, filename) => {
        if (record.disposed || record.dirWatchers.get(dirPath) !== dirEntry) return;
        if (filename === null || filename === undefined) {
          for (const paths of dirEntry.files.values()) {
            for (const filePath of paths) scheduleWatchedFileCheck(record, filePath);
          }
          return;
        }
        const rawName = typeof filename === 'string' ? filename : Buffer.isBuffer(filename) ? filename.toString('utf8') : '';
        if (!rawName) return;
        const base = normalizeWatchedBasename(rawName.split(/[\\/]/)[0]);
        const matched = dirEntry.files.get(base);
        if (!matched) return;
        for (const filePath of matched) {
          scheduleWatchedFileCheck(record, filePath);
        }
      });
      watcher.on?.('error', () => {
        if (record.dirWatchers.get(dirPath) === dirEntry) {
          demoteWatchedDirToFallback(record, dirPath);
        }
      });
      dirEntry.watcher = watcher;
    } catch {
      dirEntry.failed = true;
    }
    return dirEntry;
  };

  const disposeOpenFileWatchers = (webContentsId) => {
    const record = openFileWatchersByRenderer.get(webContentsId);
    if (!record) return;
    record.disposed = true;
    if (record.fallbackTimer) {
      clearTimeout(record.fallbackTimer);
      record.fallbackTimer = null;
    }
    for (const entry of record.files.values()) {
      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    }
    record.files.clear();
    record.fallbackFiles.clear();
    for (const dirEntry of record.dirWatchers.values()) {
      if (dirEntry.watcher) {
        try {
          dirEntry.watcher.close();
        } catch {}
      }
    }
    record.dirWatchers.clear();
    record.webContents.removeListener('did-start-navigation', record.disposeOnNavigation);
    record.webContents.removeListener('render-process-gone', record.dispose);
    record.webContents.removeListener('destroyed', record.dispose);
    openFileWatchersByRenderer.delete(webContentsId);
  };

  ipcMain.handle('fs:setWatchedFiles', (event, requestedPaths) => {
    const webContents = event.sender;
    if (!webContents || webContents.isDestroyed()) return false;

    let record = openFileWatchersByRenderer.get(webContents.id);
    if (!record) {
      const dispose = () => disposeOpenFileWatchers(webContents.id);
      const disposeOnNavigation = (_event, _url, isInPlace, isMainFrame) => {
        // PDF previews load in a child frame and must not tear down the
        // renderer's open-file watchers. Only a real top-level document change
        // invalidates the renderer subscription.
        if (isMainFrame && !isInPlace) dispose();
      };
      record = {
        webContents,
        disposed: false,
        files: new Map(),
        dirWatchers: new Map(),
        fallbackFiles: new Set(),
        fallbackTimer: null,
        dispose,
        disposeOnNavigation,
      };
      openFileWatchersByRenderer.set(webContents.id, record);
      webContents.on('did-start-navigation', disposeOnNavigation);
      webContents.once('render-process-gone', dispose);
      webContents.once('destroyed', dispose);
    }

    const nextPaths = new Set(
      (Array.isArray(requestedPaths) ? requestedPaths : [])
        .filter((filePath) => typeof filePath === 'string' && filePath.length > 0)
        .slice(0, MAX_WATCHED_EDITOR_FILES)
        .map((filePath) => path.resolve(filePath))
    );

    for (const [filePath, entry] of [...record.files.entries()]) {
      if (nextPaths.has(filePath)) continue;
      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
      record.files.delete(filePath);
      record.fallbackFiles.delete(filePath);
      const dirEntry = record.dirWatchers.get(entry.dir);
      if (dirEntry) {
        const bucket = dirEntry.files.get(entry.baseKey);
        if (bucket) {
          bucket.delete(filePath);
          if (bucket.size === 0) dirEntry.files.delete(entry.baseKey);
        }
        if (dirEntry.files.size === 0) {
          if (dirEntry.watcher) {
            try {
              dirEntry.watcher.close();
            } catch {}
          }
          record.dirWatchers.delete(entry.dir);
        }
      }
    }

    for (const filePath of nextPaths) {
      if (record.files.has(filePath)) continue;
      const dir = path.dirname(filePath);
      const baseKey = normalizeWatchedBasename(path.basename(filePath));
      const entry = {
        dir,
        baseKey,
        stat: null,
        debounceTimer: null,
        checking: false,
        recheck: false,
      };
      record.files.set(filePath, entry);
      const dirEntry = ensureWatchedDir(record, dir);
      let bucket = dirEntry.files.get(baseKey);
      if (!bucket) {
        bucket = new Set();
        dirEntry.files.set(baseKey, bucket);
      }
      bucket.add(filePath);
      if (dirEntry.failed) {
        record.fallbackFiles.add(filePath);
      }
      void readWatchedFileStat(filePath).then((initialStat) => {
        if (record.disposed || record.files.get(filePath) !== entry) return;
        if (!entry.stat) entry.stat = initialStat;
      });
    }

    scheduleFallbackPollForRecord(record);
    return true;
  });

  ipcMain.handle('fs:openLinkedFile', async (_event, input) => {
    const candidates = linkedFileCandidates(
      input?.href,
      Array.isArray(input?.baseDirs) ? input.baseDirs.slice(0, 16) : [],
      os.homedir()
    );
    for (const candidate of candidates) {
      try {
        const stats = await fs.stat(candidate);
        if (!stats.isFile()) continue;
        return {
          ok: true,
          path: candidate,
          ...(isPreviewFilePath(candidate) ? { content: '' } : await readEditorFile(candidate)),
        };
      } catch {
        // Try the next base directory or the path with its source location removed.
      }
    }
    return { ok: false, error: 'The linked file could not be found.' };
  });

  ipcMain.handle('fs:previewLinkedFile', (_event, input) =>
    previewLinkedFile({
      href: input?.href,
      baseDirs: Array.isArray(input?.baseDirs) ? input.baseDirs.slice(0, 16) : [],
      homeDir: os.homedir(),
    })
  );
  ipcMain.handle('app:previewWebLink', (_event, url) => previewWebLink(url));

  ipcMain.handle('fs:writeFile', async (_event, filePath, content, expected) => {
    const result = await writeEditorFile(filePath, content, expected);
    if (result.ok) invalidateTreeGitStatusCache();
    return result;
  });

  ipcMain.handle('fs:createFile', async (_event, filePath, content = '') => {
    const result = await createEditorFile(filePath, content);
    if (result.ok) invalidateTreeGitStatusCache();
    return result;
  });

  const drafts = editorDraftStorage(path.join(app.getPath('userData'), 'editor-drafts.json'));
  ipcMain.handle('fs:loadEditorDrafts', () => drafts.load());
  ipcMain.handle('fs:saveEditorDrafts', (_event, snapshot) => drafts.save(snapshot));
  // beforeunload cannot wait for an async modal or an in-flight autosave.
  ipcMain.on('fs:confirmEditorClose', (event, snapshot) => {
    try {
      const choice = !snapshot.length ? 0 : dialog.showMessageBoxSync({
        type: 'question',
        buttons: ['Keep drafts', 'Cancel', 'Discard changes'],
        defaultId: 0,
        cancelId: 1,
        message: snapshot.length === 1 ? 'Keep your unsaved editor changes?' : 'Keep changes in ' + snapshot.length + ' unsaved files?',
        detail: 'Kept drafts reopen in Code next time. Your files on disk will stay unchanged.',
      });
      if (choice !== 1) drafts.flush(choice === 0 ? snapshot : []);
      event.returnValue = choice !== 1;
    } catch (error) {
      dialog.showErrorBox('Could not save editor drafts', String(error.message));
      // A failed cleanup of an empty snapshot cannot trap a clean window.
      event.returnValue = snapshot.length === 0;
    }
  });

  // Create directory
  ipcMain.handle('fs:createDirectory', async (_event, dirPath) => {
    try {
      await fs.mkdir(dirPath);
      invalidateTreeGitStatusCache();
      return true;
    } catch (e) {
      console.error('createDirectory error', e);
      return false;
    }
  });

  // Delete file or dir
  ipcMain.handle('fs:deletePath', async (_event, targetPath) => {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      invalidateTreeGitStatusCache();
      return true;
    } catch (e) {
      console.error('deletePath error', e);
      return false;
    }
  });

  // Rename/move file or dir
  ipcMain.handle('fs:renamePath', async (_event, oldPath, newPath) => {
    try {
      try {
        await fs.access(newPath);
        return { ok: false, error: 'A file or folder with that name already exists.' };
      } catch {}
      await fs.rename(oldPath, newPath);
      invalidateTreeGitStatusCache();
      return { ok: true };
    } catch (e) {
      console.error('renamePath error', e);
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  const openPathInTerminal = async (targetPath) => {
    let dir = targetPath;
    try {
      const stat = await fs.stat(targetPath);
      if (!stat.isDirectory()) dir = path.dirname(targetPath);
    } catch {
      dir = path.dirname(targetPath);
    }

    await launchPathInTerminal(dir);
  };

  // Native context menu for the Code file tree. Resolves with the action the
  // renderer must perform (rename/delete/new-file/new-folder) or null when the
  // action was fully handled here (reveal, terminal, copy path) or dismissed.
  ipcMain.handle('fileTree:showContextMenu', async (event, input) => {
    const { path: targetPath, isDirectory, rootPath } = input ?? {};
    if (!targetPath) return null;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return null;

    const revealLabel =
      process.platform === 'darwin'
        ? 'Reveal in Finder'
        : process.platform === 'win32'
          ? 'Reveal in File Explorer'
          : 'Reveal in File Manager';

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };

      const template = [];
      if (isDirectory) {
        template.push(
          { label: 'New File…', click: () => finish('new-file') },
          { label: 'New Folder…', click: () => finish('new-folder') },
          { type: 'separator' }
        );
      }
      template.push(
        { label: 'Rename…', click: () => finish('rename') },
        { label: 'Delete', click: () => finish('delete') },
        { type: 'separator' },
        {
          label: revealLabel,
          click: () => {
            shell.showItemInFolder(targetPath);
            finish(null);
          },
        },
        {
          label: 'Open in Terminal',
          click: () => {
            openPathInTerminal(targetPath).catch((error) =>
              console.error('openInTerminal error', error)
            );
            finish(null);
          },
        },
        { type: 'separator' },
        {
          label: 'Copy Path',
          click: () => {
            clipboard.writeText(targetPath);
            finish(null);
          },
        }
      );
      if (rootPath) {
        template.push({
          label: 'Copy Relative Path',
          click: () => {
            clipboard.writeText(path.relative(rootPath, targetPath));
            finish(null);
          },
        });
      }

      const menu = Menu.buildFromTemplate(template);
      // The close callback fires before item click handlers, so defer the
      // "dismissed" resolution one tick to let a click win the race.
      menu.popup({ window: win, callback: () => setTimeout(() => finish(null), 0) });
    });
  });

  // Native confirmation dialog before deleting a tree entry.
  ipcMain.handle('fileTree:confirmDelete', async (event, input) => {
    const { path: targetPath, isDirectory } = input ?? {};
    if (!targetPath) return false;
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = {
      type: 'warning',
      buttons: ['Delete', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: `Delete “${path.basename(targetPath)}”?`,
      detail: isDirectory
        ? 'The folder and all of its contents will be deleted. This cannot be undone.'
        : 'This cannot be undone.',
    };
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    return response === 0;
  });

  ipcMain.handle('git:getState', async (_event, projectPath) => {
    try {
      if (!projectPath) {
        return { ok: false, branches: [], hasUncommittedChanges: false, error: 'Missing project path.' };
      }

      return await getGitStateForPath(projectPath);
    } catch (error) {
      const detail = error?.stderr?.toString().trim() || error?.message || String(error);
      const isPlainProject = /not a git repository/i.test(detail);
      return {
        ok: false,
        isGitRepository: false,
        sourceProvider: isPlainProject ? 'none' : 'other',
        originUrl: null,
        branches: [],
        hasUncommittedChanges: false,
        error: isPlainProject ? 'This project is ready to publish to Durango Cloud.' : detail,
      };
    }
  });

  ipcMain.handle('git:checkoutBranch', async (_event, input) => {
    try {
      const projectPath = input?.projectPath;
      const branchName = String(input?.branchName ?? '').trim();
      const create = Boolean(input?.create);
      if (!projectPath || !branchName) {
        return { ok: false, error: 'Missing project path or branch name.' };
      }

      const gitRoot = await getGitRoot(projectPath);
      if (create) {
        const valid = await validateNewBranchName(branchName);
        if (!valid) {
          return { ok: false, error: 'Invalid branch name.' };
        }
        await execFileAsync('git', ['-C', gitRoot, 'checkout', '-b', branchName]);
      } else {
        const state = await getGitStateForPath(projectPath);
        if (state.hasUncommittedChanges) {
          return { ok: false, error: 'Commit or discard local changes before switching branches.' };
        }
        if (!state.branches.some((branch) => branch.name === branchName)) {
          return { ok: false, error: `Unknown branch: ${branchName}` };
        }
        await execFileAsync('git', ['-C', gitRoot, 'checkout', branchName]);
      }

      return { ok: true, state: await getGitStateForPath(projectPath) };
    } catch (error) {
      return { ok: false, error: error?.stderr?.toString().trim() || error?.message || String(error) };
    }
  });

  const pushBranchToSourceControl = async (gitRoot, branch, { signal } = {}) => {
    const state = await getGitStateForPath(gitRoot);
    if (state.sourceProvider === 'orion') {
      const session = await readRepositorySession();
      if (!session?.token) {
        const error = new Error('Sign in to your Durango account before pushing.');
        error.needsAuth = true;
        throw error;
      }
      return await pushOrionSourceControl({ gitRoot, branch, token: session.token, signal });
    }
    const pushed = await execFileAsync('git', ['-C', gitRoot, 'push', '-u', 'origin', branch], { signal });
    return {
      ok: true,
      branch,
      pushedToOrion: false,
      mirrorWarning: null,
      alreadyUpToDate: gitPushWasAlreadyUpToDate(pushed),
    };
  };

  // The navbar action passes `{ projectPath, modelId, reasoningEffort }`; older
  // callers passed the path alone and keep the diffstat-style fallback message.
  ipcMain.handle('git:commitAndPush', async (_event, input) => {
    let committed = false;
    let pushAttempted = false;
    try {
      const request = typeof input === 'string' ? { projectPath: input } : (input ?? {});
      const { projectPath } = request;
      if (!projectPath) {
        return { ok: false, error: 'Missing project path.' };
      }

      const gitRoot = await getGitRoot(projectPath);
      const state = await getGitStateForPath(projectPath);
      if (!state.currentBranch) {
        return { ok: false, error: 'Cannot push from a detached HEAD.' };
      }

      const entries = await readGitStatusEntries(gitRoot);
      if (entries.length === 0) {
        // A previous click may have committed successfully before its push was
        // rejected. A clean worktree must still retry that push; a true no-op is
        // reported as already up to date instead of as a commit failure.
        pushAttempted = true;
        const pushed = await pushBranchToSourceControl(gitRoot, state.currentBranch);
        return {
          ok: true,
          branch: state.currentBranch,
          committed: false,
          pushed: true,
          alreadyUpToDate: Boolean(pushed.alreadyUpToDate),
          ...(pushed.mirrorWarning ? { mirrorWarning: pushed.mirrorWarning } : {}),
          state: await getGitStateForPath(projectPath),
        };
      }

      await execFileAsync('git', ['-C', gitRoot, 'add', '-A']);
      const stagedHasChanges = !(await commandSucceeds('git', ['-C', gitRoot, 'diff', '--cached', '--quiet']));
      if (!stagedHasChanges) {
        return { ok: false, error: 'No staged changes to commit.' };
      }

      // Freeze the index across the message turn: staging keeps moving while the model writes, and committing after
      // that would ship changes the message never described.
      const indexTree = await readGitIndexTree(gitRoot);
      const stagedEntries = await readStagedGitEntries(gitRoot);
      const message = await writeGitCommitMessage({
        gitRoot,
        entries: stagedEntries,
        modelId: request.modelId,
        reasoningEffort: request.reasoningEffort,
      });
      if ((await readGitIndexTree(gitRoot)) !== indexTree) {
        return {
          ok: false,
          error: 'Staged changes changed while Durango Code was preparing the commit. Try again.',
        };
      }
      if ((await getCurrentGitBranch(gitRoot)) !== state.currentBranch) {
        return {
          ok: false,
          error: `The repository moved off ${state.currentBranch} while Durango Code was preparing the commit. Try again.`,
        };
      }

      await execFileAsync('git', ['-C', gitRoot, 'commit', '-m', message]);
      committed = true;
      pushAttempted = true;
      const pushed = await pushBranchToSourceControl(gitRoot, state.currentBranch);

      return {
        ok: true,
        branch: state.currentBranch,
        message,
        committed: true,
        pushed: true,
        alreadyUpToDate: Boolean(pushed.alreadyUpToDate),
        ...(pushed.mirrorWarning ? { mirrorWarning: pushed.mirrorWarning } : {}),
        state: await getGitStateForPath(projectPath),
      };
    } catch (error) {
      if (pushAttempted) {
        return { ok: false, committed, ...describeGitPushFailure(error, { committed }) };
      }
      return { ok: false, error: error?.stderr?.toString().trim() || error?.message || String(error) };
    }
  });

  // --- Git commit messages written by the text-generation model ------------

  const truncateForPrompt = (text, limit) =>
    text.length > limit ? `${text.slice(0, limit)}\n… (truncated)` : text;

  // Models answer with fences/labels no matter how firmly the prompt forbids
  // them; strip the common wrappers so the raw message survives.
  const cleanGeneratedGitMessage = (text) => {
    let candidate = (text || '').trim();
    candidate = candidate.replace(/^```[a-z]*\s*\n?/i, '').replace(/\n?```\s*$/, '');
    candidate = candidate.replace(/^(commit message|pr description|title)\s*[:：]\s*/i, '');
    return candidate.trim();
  };

  // Describe only the index snapshot that will be committed. Edits made while
  // the model writes the message remain in the worktree for a later commit.
  // The prompt only ever sees the first ~14k chars, so the diff read is bounded
  // well below the full index and an oversized diff degrades to the diffstat
  // (and then to the file list alone) instead of failing the commit.
  const readStagedGitChangesContext = async (gitRoot, entries) => {
    const fileList = entries
      .map((entry) => `${entry.kind}\t${entry.relativePath}`)
      .join('\n');

    let diff = '';
    try {
      ({ stdout: diff } = await execFileAsync('git', ['-C', gitRoot, 'diff', '--cached'], {
        maxBuffer: 1024 * 1024 * 4,
      }));
    } catch {
      try {
        ({ stdout: diff } = await execFileAsync(
          'git',
          ['-C', gitRoot, 'diff', '--cached', '--stat'],
          { maxBuffer: 1024 * 1024 }
        ));
      } catch {
        diff = '';
      }
    }

    return `Staged files:\n${fileList}\nDiff:\n${truncateForPrompt(diff, 14000)}`;
  };

  const readStagedGitEntries = async (gitRoot) => {
    const { stdout } = await execFileAsync('git', [
      '-C',
      gitRoot,
      'diff',
      '--cached',
      '--name-status',
      '-z',
    ]);
    const fields = stdout.split('\0');
    const entries = [];
    let index = 0;

    while (index < fields.length) {
      const rawStatus = fields[index++];
      if (!rawStatus) break;
      const status = rawStatus[0];
      const sourcePath = fields[index++];
      const relativePath =
        status === 'R' || status === 'C' ? fields[index++] : sourcePath;
      if (!relativePath) continue;
      const kind = {
        A: 'added',
        C: 'copied',
        D: 'deleted',
        M: 'modified',
        R: 'renamed',
        U: 'conflicted',
      }[status] ?? 'modified';
      entries.push({ kind, relativePath });
    }

    return entries;
  };

  const readGitIndexTree = async (gitRoot) => {
    const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'write-tree']);
    return stdout.trim();
  };

  // Ask the text-generation model for a commit message describing the staged
  // entries. Without a model — or when the turn comes back empty because the
  // model is unavailable or errored — this degrades to the mechanical
  // "Update N files" summary rather than blocking the commit.
  const writeGitCommitMessage = async ({ gitRoot, entries, modelId, reasoningEffort, signal }) => {
    if (modelId) {
      const context = await readStagedGitChangesContext(gitRoot, entries);
      const prompt =
        'Write a git commit message for the changes below. First line: a specific summary under 72 characters. Then a blank line, then a short ' +
        'body of bullet points covering the substantive changes. Reply with ONLY the commit ' +
        'message — no quotes, no code fences, no commentary.\n\n' +
        context;
      const generated = cleanGeneratedGitMessage(
        await runOneShotForModelId(modelId, prompt, gitRoot, { reasoningEffort, signal })
      );
      if (generated) return generated;
    }
    return commitMessageForEntries(entries);
  };


  const saveAttachment = async (_event, input) => {
    try {
      const mimeType = String(input?.mimeType || '').toLowerCase();
      const originalName = sanitizeAttachmentName(input?.name);
      const data = input?.data;

      if (!data) {
        return { ok: false, error: 'The attachment data is missing.' };
      }

      const id = crypto.randomUUID();
      const attachmentDir = getAttachmentDirectoryPath();
      const buffer = Buffer.from(data);
      await fs.mkdir(attachmentDir, { recursive: true });

      if (isHeicInput(originalName, mimeType)) {
        // Chromium can't render HEIC and the model APIs don't accept it: keep
        // a JPEG copy. If conversion fails, attach the original as a plain file.
        const heicPath = path.join(attachmentDir, `${id}-${originalName}`);
        const jpegPath = path.join(attachmentDir, `${id}-${jpegNameForHeic(originalName)}`);
        await fs.writeFile(heicPath, buffer);
        try {
          await convertHeicToJpeg(heicPath, jpegPath);
          await fs.rm(heicPath, { force: true });
          const { size } = await fs.stat(jpegPath);
          return {
            ok: true,
            attachment: { id, name: originalName, path: jpegPath, mimeType: 'image/jpeg', size },
          };
        } catch (error) {
          console.error('HEIC conversion failed', error);
          await fs.rm(jpegPath, { force: true });
          return {
            ok: true,
            attachment: {
              id,
              name: originalName,
              path: heicPath,
              mimeType: 'application/octet-stream',
              size: buffer.byteLength,
            },
          };
        }
      }

      const resolvedMime = resolveAttachmentMimeType({ name: originalName, mimeType }, originalName);
      let effectiveMimeType = mimeType || 'application/octet-stream';
      if (SUPPORTED_IMAGE_MIME_TYPES.has(resolvedMime)) {
        const validation = await validateImageBuffer(buffer, {
          fileName: originalName,
          mimeType: resolvedMime,
          nativeImage,
        });
        if (!validation.ok) {
          return { ok: false, error: validation.message };
        }
        effectiveMimeType = validation.mimeType;
      }

      const safeFileName = `${id}-${ensureMediaExtension(originalName, effectiveMimeType)}`;
      const filePath = path.join(attachmentDir, safeFileName);
      await fs.writeFile(filePath, buffer);

      return {
        ok: true,
        attachment: {
          id,
          name: originalName,
          path: filePath,
          mimeType: effectiveMimeType,
          size: buffer.byteLength,
        },
      };
    } catch (e) {
      console.error('saveAttachment error', e);
      return { ok: false, error: e?.message ?? String(e) };
    }
  };

  ipcMain.handle('attachment:preserveReplyImages', (_event, urls) =>
    preserveReplyImages(getAttachmentDirectoryPath(), urls, {
      getRemoteAttachmentCacheDir,
      resolveRemoteMedia,
    })
  );
  ipcMain.handle('attachment:save', saveAttachment);
  ipcMain.handle('attachment:saveImage', saveAttachment);


  // Path helpers (so renderer doesn't need node path)
  ipcMain.handle('project:findIcon', async (_event, projectPath) => {
    try {
      return await findProjectIcon(projectPath, { nativeImage });
    } catch (error) {
      console.error('project:findIcon error', error);
      return null;
    }
  });

  // "Open with" apps (macOS): detect installed apps and open the project in them.
  // cliRelPaths: VS Code-fork CLI binaries inside the bundle. Launching through
  // them opens the folder in an editor window; `open -a` can land on the app's
  // agents/dashboard view instead (e.g. Cursor).
  const OPEN_WITH_CANDIDATES = [
    {
      id: 'cursor',
      name: 'Cursor',
      bundles: ['Cursor.app'],
      cliRelPaths: ['Contents/Resources/app/bin/cursor', 'Contents/Resources/app/bin/code'],
    },
    // Prefer the code-editor app ("Antigravity IDE.app") over the agents app ("Antigravity.app").
    {
      id: 'antigravity',
      name: 'Antigravity',
      bundles: ['Antigravity IDE.app', 'Antigravity.app'],
      cliRelPaths: ['Contents/Resources/app/bin/antigravity-ide'],
    },
    { id: 'ghostty', name: 'Ghostty', bundles: ['Ghostty.app'] },
    {
      id: 'terminal',
      name: 'Terminal',
      bundles: [],
      absolutePaths: [
        '/System/Applications/Utilities/Terminal.app',
        '/Applications/Utilities/Terminal.app',
      ],
    },
    {
      id: 'finder',
      name: 'Finder',
      bundles: [],
      absolutePaths: ['/System/Library/CoreServices/Finder.app'],
    },
    {
      id: 'vscode',
      name: 'VS Code',
      bundles: ['Visual Studio Code.app'],
      cliRelPaths: ['Contents/Resources/app/bin/code'],
    },
  ];

  let openWithAppsCache = null;

  function resolveOpenWithAppPath(candidate) {
    const roots = [path.join(app.getPath('home'), 'Applications'), '/Applications'];
    const candidatePaths = [
      ...(candidate.absolutePaths ?? []),
      ...candidate.bundles.flatMap((bundle) => roots.map((root) => path.join(root, bundle))),
    ];
    return candidatePaths.find((appPath) => existsSync(appPath)) ?? null;
  }

  // app.getFileIcon returns a generic document icon for .app bundles on macOS,
  // so pull the real icon out of the bundle (Info.plist -> .icns -> png via sips).
  async function extractMacAppIcon(appPath) {
    try {
      const resourcesDir = path.join(appPath, 'Contents', 'Resources');
      const candidates = [];
      try {
        const { stdout } = await execFileAsync('plutil', [
          '-extract', 'CFBundleIconFile', 'raw', '-o', '-',
          path.join(appPath, 'Contents', 'Info.plist'),
        ]);
        const iconFile = stdout.trim();
        if (iconFile) {
          candidates.push(
            path.join(resourcesDir, iconFile.endsWith('.icns') ? iconFile : `${iconFile}.icns`)
          );
        }
      } catch {
        // No CFBundleIconFile entry; fall through to common icon names.
      }
      candidates.push(path.join(resourcesDir, 'AppIcon.icns'));
      let icnsPath = candidates.find((candidate) => existsSync(candidate));
      if (!icnsPath) {
        const entries = await fs.readdir(resourcesDir).catch(() => []);
        const firstIcns = entries.find((name) => name.endsWith('.icns'));
        if (firstIcns) icnsPath = path.join(resourcesDir, firstIcns);
      }
      if (!icnsPath) return null;

      const outPath = path.join(app.getPath('temp'), `orion-openwith-${crypto.randomUUID()}.png`);
      try {
        await execFileAsync('sips', [
          '-s', 'format', 'png', '--resampleHeightWidthMax', '64',
          icnsPath, '--out', outPath,
        ]);
        const image = nativeImage.createFromPath(outPath);
        return image.isEmpty() ? null : image.toDataURL();
      } finally {
        await fs.unlink(outPath).catch(() => {});
      }
    } catch {
      return null;
    }
  }

  ipcMain.handle('openWith:listApps', async () => {
    if (process.platform !== 'darwin') return [];
    if (openWithAppsCache) return openWithAppsCache;

    const installed = OPEN_WITH_CANDIDATES.map((candidate) => ({
      candidate,
      appPath: resolveOpenWithAppPath(candidate),
    })).filter((entry) => Boolean(entry.appPath));
    const apps = await Promise.all(
      installed.map(async ({ candidate, appPath }) => ({
        id: candidate.id,
        name: candidate.name,
        // Icon is optional; the renderer falls back to a generic glyph.
        icon: await extractMacAppIcon(appPath),
      }))
    );
    openWithAppsCache = apps;
    return apps;
  });

  ipcMain.handle('openWith:open', async (_event, input) => {
    const { appId, projectPath } = input ?? {};
    try {
      if (typeof projectPath !== 'string' || !existsSync(projectPath)) {
        return { ok: false, error: 'Project folder not found' };
      }
      const candidate = OPEN_WITH_CANDIDATES.find((entry) => entry.id === appId);
      if (!candidate) return { ok: false, error: 'Unknown app' };

      if (candidate.id === 'finder') {
        const error = await shell.openPath(projectPath);
        return error ? { ok: false, error } : { ok: true };
      }

      const appPath = resolveOpenWithAppPath(candidate);
      if (!appPath) return { ok: false, error: `${candidate.name} is not installed` };

      const cliPath = (candidate.cliRelPaths ?? [])
        .map((rel) => path.join(appPath, rel))
        .find((cli) => existsSync(cli));
      if (cliPath) {
        try {
          await execFileAsync(cliPath, [projectPath]);
          return { ok: true };
        } catch (error) {
          console.error(`openWith: ${candidate.id} CLI failed, falling back to open -a`, error);
        }
      }
      await execFileAsync('open', ['-a', appPath, projectPath]);
      return { ok: true };
    } catch (error) {
      console.error('openWith:open error', error);
      return { ok: false, error: error?.message ?? 'Failed to open' };
    }
  });


  ipcMain.handle('path:basename', (_e, p) => path.basename(p));
  ipcMain.handle('path:join', (_e, ...parts) => path.join(...parts));


  return {
    pushBranchToSourceControl,
    setOpenFileWatchersSuspended,
  };
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Editor, {
  DiffEditor as BaseDiffEditor,
  loader,
  type DiffEditorProps,
  type DiffOnMount,
  type EditorProps,
  type OnMount,
} from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import JsonWorker from 'monaco-editor/languages/features/json/json.worker.js?worker';

// Configure Monaco's Web Workers once before the editor initializes so language
// and diff services run off the main thread. Vite emits these `?worker` imports
// as separate lazy ES worker chunks outside the main renderer entry bundle.
let monacoWorkersConfigured = false;
const ensureMonacoEnvironment = () => {
  if (monacoWorkersConfigured || typeof self === 'undefined') return;
  monacoWorkersConfigured = true;
  if (self.MonacoEnvironment?.getWorker) return;
  self.MonacoEnvironment = {
    ...self.MonacoEnvironment,
    getWorker(_workerId: string, label: string) {
      if (label === 'json') return new JsonWorker();
      return new EditorWorker();
    },
  };
};

ensureMonacoEnvironment();

// Use bundled Monaco instead of the CDN. Keeping this configuration beside
// the editor means neither package enters the renderer's startup graph.
loader.config({ monaco });

// Register language contributions lazily on demand (matching src/app/language.ts)
// instead of eagerly importing all 62 languages + 1.25 MB jsonMode on first open.
const MONACO_LANGUAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  abap: () => import('monaco-editor/languages/definitions/abap/register'),
  apex: () => import('monaco-editor/languages/definitions/apex/register'),
  azcli: () => import('monaco-editor/languages/definitions/azcli/register'),
  bat: () => import('monaco-editor/languages/definitions/bat/register'),
  bicep: () => import('monaco-editor/languages/definitions/bicep/register'),
  clojure: () => import('monaco-editor/languages/definitions/clojure/register'),
  coffee: () => import('monaco-editor/languages/definitions/coffee/register'),
  cpp: () => import('monaco-editor/languages/definitions/cpp/register'),
  csharp: () => import('monaco-editor/languages/definitions/csharp/register'),
  css: () => import('monaco-editor/languages/definitions/css/register'),
  dart: () => import('monaco-editor/languages/definitions/dart/register'),
  dockerfile: () => import('monaco-editor/languages/definitions/dockerfile/register'),
  ecl: () => import('monaco-editor/languages/definitions/ecl/register'),
  elixir: () => import('monaco-editor/languages/definitions/elixir/register'),
  fsharp: () => import('monaco-editor/languages/definitions/fsharp/register'),
  go: () => import('monaco-editor/languages/definitions/go/register'),
  graphql: () => import('monaco-editor/languages/definitions/graphql/register'),
  handlebars: () => import('monaco-editor/languages/definitions/handlebars/register'),
  hcl: () => import('monaco-editor/languages/definitions/hcl/register'),
  html: () => import('monaco-editor/languages/definitions/html/register'),
  ini: () => import('monaco-editor/languages/definitions/ini/register'),
  java: () => import('monaco-editor/languages/definitions/java/register'),
  javascript: () => import('monaco-editor/languages/definitions/javascript/register'),
  json: () => import('monaco-editor/language/json/monaco.contribution'),
  julia: () => import('monaco-editor/languages/definitions/julia/register'),
  kotlin: () => import('monaco-editor/languages/definitions/kotlin/register'),
  less: () => import('monaco-editor/languages/definitions/less/register'),
  liquid: () => import('monaco-editor/languages/definitions/liquid/register'),
  lua: () => import('monaco-editor/languages/definitions/lua/register'),
  markdown: () => import('monaco-editor/languages/definitions/markdown/register'),
  mdx: () => import('monaco-editor/languages/definitions/mdx/register'),
  msdax: () => import('monaco-editor/languages/definitions/msdax/register'),
  mysql: () => import('monaco-editor/languages/definitions/mysql/register'),
  'objective-c': () => import('monaco-editor/languages/definitions/objective-c/register'),
  perl: () => import('monaco-editor/languages/definitions/perl/register'),
  php: () => import('monaco-editor/languages/definitions/php/register'),
  powershell: () => import('monaco-editor/languages/definitions/powershell/register'),
  pug: () => import('monaco-editor/languages/definitions/pug/register'),
  python: () => import('monaco-editor/languages/definitions/python/register'),
  r: () => import('monaco-editor/languages/definitions/r/register'),
  razor: () => import('monaco-editor/languages/definitions/razor/register'),
  redis: () => import('monaco-editor/languages/definitions/redis/register'),
  restructuredtext: () => import('monaco-editor/languages/definitions/restructuredtext/register'),
  ruby: () => import('monaco-editor/languages/definitions/ruby/register'),
  rust: () => import('monaco-editor/languages/definitions/rust/register'),
  sb: () => import('monaco-editor/languages/definitions/sb/register'),
  scala: () => import('monaco-editor/languages/definitions/scala/register'),
  scheme: () => import('monaco-editor/languages/definitions/scheme/register'),
  scss: () => import('monaco-editor/languages/definitions/scss/register'),
  shell: () => import('monaco-editor/languages/definitions/shell/register'),
  solidity: () => import('monaco-editor/languages/definitions/solidity/register'),
  sql: () => import('monaco-editor/languages/definitions/sql/register'),
  st: () => import('monaco-editor/languages/definitions/st/register'),
  swift: () => import('monaco-editor/languages/definitions/swift/register'),
  systemverilog: () => import('monaco-editor/languages/definitions/systemverilog/register'),
  tcl: () => import('monaco-editor/languages/definitions/tcl/register'),
  twig: () => import('monaco-editor/languages/definitions/twig/register'),
  typescript: () => import('monaco-editor/languages/definitions/typescript/register'),
  vb: () => import('monaco-editor/languages/definitions/vb/register'),
  wgsl: () => import('monaco-editor/languages/definitions/wgsl/register'),
  xml: () => import('monaco-editor/languages/definitions/xml/register'),
  yaml: () => import('monaco-editor/languages/definitions/yaml/register'),
};

// Languages whose Monarch grammar embeds other languages via nextEmbedded.
const EMBEDDED_COMPANIONS: Record<string, readonly string[]> = {
  graphql: ['markdown'],
  handlebars: ['javascript', 'css'],
  html: ['javascript', 'css'],
  less: ['javascript'],
  liquid: ['javascript', 'css'],
  markdown: ['javascript', 'css'],
  mdx: ['yaml', 'javascript'],
  php: ['html', 'javascript', 'css'],
  pug: ['javascript', 'css'],
  razor: ['html', 'javascript', 'css'],
  twig: ['html', 'javascript', 'css'],
};

export const MONACO_LANGUAGE_IDS = Object.freeze(Object.keys(MONACO_LANGUAGE_LOADERS));

const loadedLanguages = new Set<string>(['plaintext']);
const languageLoadPromises = new Map<string, Promise<boolean>>();

const loadSingleLanguage = (language: string): Promise<boolean> => {
  if (loadedLanguages.has(language)) return Promise.resolve(true);
  if (!Object.hasOwn(MONACO_LANGUAGE_LOADERS, language)) return Promise.resolve(false);
  let pending = languageLoadPromises.get(language);
  if (!pending) {
    pending = MONACO_LANGUAGE_LOADERS[language]()
      .then(() => {
        loadedLanguages.add(language);
        return true;
      })
      .catch(() => {
        languageLoadPromises.delete(language);
        return false;
      });
    languageLoadPromises.set(language, pending);
  }
  return pending;
};

const isLanguageReady = (language: string | undefined): boolean => {
  if (!language || !loadedLanguages.has(language)) return false;
  const companions = Object.hasOwn(EMBEDDED_COMPANIONS, language) ? EMBEDDED_COMPANIONS[language] : [];
  return companions.every((companion) => loadedLanguages.has(companion));
};

export const ensureMonacoLanguage = (language: string | undefined): Promise<boolean> => {
  if (!language || isLanguageReady(language)) return Promise.resolve(true);
  if (!Object.hasOwn(MONACO_LANGUAGE_LOADERS, language)) return Promise.resolve(false);
  const companions = Object.hasOwn(EMBEDDED_COMPANIONS, language) ? EMBEDDED_COMPANIONS[language] : [];
  if (companions.length === 0) return loadSingleLanguage(language);
  return Promise.all([loadSingleLanguage(language), ...companions.map(loadSingleLanguage)]).then((results) =>
    results.every(Boolean)
  );
};

// Always resolve to an already-registered language ID (or 'plaintext') before
// handing a language to @monaco-editor/react. Passing an unregistered language
// ID (or undefined with a path) creates a reactive LanguageSelection that fires
// synchronously inside monaco.languages.register() *before* onLanguage /
// registerTokensProviderFactory / onLanguageEncountered register, permanently
// preventing JSON setupMode and Monarch language configuration for the session.
const resolvedLanguage = (language: string | undefined): string =>
  language && isLanguageReady(language) ? language : 'plaintext';

const applyModelLanguage = (model: monaco.editor.ITextModel | null, language: string) => {
  if (!model || model.isDisposed()) return;
  if (model.getLanguageId() !== language) {
    monaco.editor.setModelLanguage(model, language);
  }
};

export function DiffEditor(props: DiffEditorProps) {
  const { onMount, language, originalLanguage, modifiedLanguage, originalModelPath, modifiedModelPath, ...rest } =
    props;
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [, setReadyVersion] = useState(0);
  const origTarget = originalLanguage ?? language;
  const modTarget = modifiedLanguage ?? language;
  const effectiveOrigLang = resolvedLanguage(origTarget);
  const effectiveModLang = resolvedLanguage(modTarget);
  const effectiveRef = useRef({ orig: effectiveOrigLang, mod: effectiveModLang });
  effectiveRef.current = { orig: effectiveOrigLang, mod: effectiveModLang };

  useEffect(() => {
    let cancelled = false;
    const needed = [origTarget, modTarget].filter(
      (entry): entry is string => Boolean(entry && !isLanguageReady(entry))
    );
    if (needed.length === 0) return undefined;
    void Promise.all(needed.map((entry) => ensureMonacoLanguage(entry))).then((results) => {
      if (!cancelled && results.some(Boolean)) setReadyVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [origTarget, modTarget]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    applyModelLanguage(editor.getOriginalEditor().getModel(), effectiveOrigLang);
    applyModelLanguage(editor.getModifiedEditor().getModel(), effectiveModLang);
  }, [effectiveOrigLang, effectiveModLang, originalModelPath, modifiedModelPath]);

  const onMountRef = useRef(onMount);
  onMountRef.current = onMount;

  const handleMount = useCallback<DiffOnMount>((editor, monacoInstance) => {
    editorRef.current = editor;
    applyModelLanguage(editor.getOriginalEditor().getModel(), effectiveRef.current.orig);
    applyModelLanguage(editor.getModifiedEditor().getModel(), effectiveRef.current.mod);
    onMountRef.current?.(editor, monacoInstance);
  }, []);

  return (
    <BaseDiffEditor
      {...rest}
      language={undefined}
      originalLanguage={effectiveOrigLang}
      modifiedLanguage={effectiveModLang}
      originalModelPath={originalModelPath}
      modifiedModelPath={modifiedModelPath}
      onMount={handleMount}
    />
  );
}

export default function MonacoEditor(props: EditorProps) {
  const { onMount, language, defaultLanguage, path, ...rest } = props;
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [, setReadyVersion] = useState(0);
  const targetLanguage = language ?? defaultLanguage;
  const effectiveLanguage = resolvedLanguage(targetLanguage);
  const effectiveLangRef = useRef(effectiveLanguage);
  effectiveLangRef.current = effectiveLanguage;

  useEffect(() => {
    if (!targetLanguage || isLanguageReady(targetLanguage)) return undefined;
    let cancelled = false;
    void ensureMonacoLanguage(targetLanguage).then((ok) => {
      if (!cancelled && ok) setReadyVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [targetLanguage]);

  // Upgrade cached models reused by @monaco-editor/react across tab switches.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    applyModelLanguage(editor.getModel(), effectiveLanguage);
  }, [effectiveLanguage, path]);

  const onMountRef = useRef(onMount);
  onMountRef.current = onMount;

  const handleMount = useCallback<OnMount>((editor, monacoInstance) => {
    editorRef.current = editor;
    applyModelLanguage(editor.getModel(), effectiveLangRef.current);
    onMountRef.current?.(editor, monacoInstance);
  }, []);

  return (
    <Editor
      {...rest}
      path={path}
      language={effectiveLanguage}
      defaultLanguage={undefined}
      onMount={handleMount}
    />
  );
}

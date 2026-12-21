import type { LanguageRegistration } from 'shiki/core';
import type { LangImporter, LangsRegistry } from './codeHighlightEngine';

type CuratedLangEntry = {
  id: string;
  aliases?: readonly string[];
  load: LangImporter;
};

const wrap = (loader: () => Promise<{ default: LanguageRegistration[] }>): LangImporter => loader;

/**
 * Curated developer language grammars for fenced code highlighting.
 * Replaces importing the full 242-grammar `shiki/langs` bundle (~7.85 MB across
 * 242 chunks, including ~774 KB emacs-lisp and ~261 KB wolfram) with the
 * languages developers and agents actually use. Unlisted exotic fence languages
 * degrade gracefully to plain text in `codeHighlightEngine.ts`.
 */
const CURATED_LANGS: readonly CuratedLangEntry[] = [
  // Web & JS/TS
  { id: 'javascript', aliases: ['js', 'cjs', 'mjs'], load: wrap(() => import('@shikijs/langs/javascript')) },
  { id: 'typescript', aliases: ['ts', 'cts', 'mts'], load: wrap(() => import('@shikijs/langs/typescript')) },
  { id: 'jsx', load: wrap(() => import('@shikijs/langs/jsx')) },
  { id: 'tsx', load: wrap(() => import('@shikijs/langs/tsx')) },
  { id: 'html', load: wrap(() => import('@shikijs/langs/html')) },
  { id: 'css', load: wrap(() => import('@shikijs/langs/css')) },
  { id: 'scss', load: wrap(() => import('@shikijs/langs/scss')) },
  { id: 'sass', load: wrap(() => import('@shikijs/langs/sass')) },
  { id: 'less', load: wrap(() => import('@shikijs/langs/less')) },
  { id: 'vue', load: wrap(() => import('@shikijs/langs/vue')) },
  { id: 'svelte', load: wrap(() => import('@shikijs/langs/svelte')) },
  { id: 'astro', load: wrap(() => import('@shikijs/langs/astro')) },
  { id: 'graphql', aliases: ['gql'], load: wrap(() => import('@shikijs/langs/graphql')) },
  { id: 'prisma', load: wrap(() => import('@shikijs/langs/prisma')) },
  { id: 'http', load: wrap(() => import('@shikijs/langs/http')) },

  // Data, config & docs
  { id: 'json', load: wrap(() => import('@shikijs/langs/json')) },
  { id: 'jsonc', load: wrap(() => import('@shikijs/langs/jsonc')) },
  { id: 'json5', load: wrap(() => import('@shikijs/langs/json5')) },
  { id: 'jsonl', load: wrap(() => import('@shikijs/langs/jsonl')) },
  { id: 'yaml', aliases: ['yml'], load: wrap(() => import('@shikijs/langs/yaml')) },
  { id: 'toml', load: wrap(() => import('@shikijs/langs/toml')) },
  { id: 'xml', load: wrap(() => import('@shikijs/langs/xml')) },
  { id: 'ini', aliases: ['properties'], load: wrap(() => import('@shikijs/langs/ini')) },
  { id: 'dotenv', load: wrap(() => import('@shikijs/langs/dotenv')) },
  { id: 'csv', load: wrap(() => import('@shikijs/langs/csv')) },
  { id: 'tsv', load: wrap(() => import('@shikijs/langs/tsv')) },
  { id: 'markdown', aliases: ['md'], load: wrap(() => import('@shikijs/langs/markdown')) },
  { id: 'mdx', load: wrap(() => import('@shikijs/langs/mdx')) },
  { id: 'mermaid', aliases: ['mmd'], load: wrap(() => import('@shikijs/langs/mermaid')) },
  { id: 'diff', load: wrap(() => import('@shikijs/langs/diff')) },
  { id: 'git-commit', load: wrap(() => import('@shikijs/langs/git-commit')) },
  { id: 'git-rebase', load: wrap(() => import('@shikijs/langs/git-rebase')) },
  { id: 'latex', load: wrap(() => import('@shikijs/langs/latex')) },
  { id: 'rst', load: wrap(() => import('@shikijs/langs/rst')) },
  { id: 'regexp', aliases: ['regex'], load: wrap(() => import('@shikijs/langs/regexp')) },
  { id: 'codeowners', load: wrap(() => import('@shikijs/langs/codeowners')) },
  { id: 'ssh-config', load: wrap(() => import('@shikijs/langs/ssh-config')) },
  { id: 'systemd', load: wrap(() => import('@shikijs/langs/systemd')) },
  { id: 'kdl', load: wrap(() => import('@shikijs/langs/kdl')) },
  { id: 'cue', load: wrap(() => import('@shikijs/langs/cue')) },

  // Systems & compiled
  { id: 'c', load: wrap(() => import('@shikijs/langs/c')) },
  { id: 'cpp', aliases: ['c++'], load: wrap(() => import('@shikijs/langs/cpp')) },
  { id: 'csharp', aliases: ['c#', 'cs'], load: wrap(() => import('@shikijs/langs/csharp')) },
  { id: 'fsharp', aliases: ['f#', 'fs'], load: wrap(() => import('@shikijs/langs/fsharp')) },
  { id: 'rust', aliases: ['rs'], load: wrap(() => import('@shikijs/langs/rust')) },
  { id: 'go', load: wrap(() => import('@shikijs/langs/go')) },
  { id: 'zig', load: wrap(() => import('@shikijs/langs/zig')) },
  { id: 'java', load: wrap(() => import('@shikijs/langs/java')) },
  { id: 'kotlin', aliases: ['kt', 'kts'], load: wrap(() => import('@shikijs/langs/kotlin')) },
  { id: 'swift', load: wrap(() => import('@shikijs/langs/swift')) },
  { id: 'objective-c', aliases: ['objc'], load: wrap(() => import('@shikijs/langs/objective-c')) },
  { id: 'asm', load: wrap(() => import('@shikijs/langs/asm')) },
  { id: 'llvm', load: wrap(() => import('@shikijs/langs/llvm')) },
  { id: 'wasm', load: wrap(() => import('@shikijs/langs/wasm')) },
  { id: 'glsl', load: wrap(() => import('@shikijs/langs/glsl')) },
  { id: 'hlsl', load: wrap(() => import('@shikijs/langs/hlsl')) },
  { id: 'wgsl', load: wrap(() => import('@shikijs/langs/wgsl')) },
  { id: 'solidity', load: wrap(() => import('@shikijs/langs/solidity')) },
  { id: 'proto', aliases: ['protobuf'], load: wrap(() => import('@shikijs/langs/proto')) },

  // Scripting & functional
  { id: 'python', aliases: ['py'], load: wrap(() => import('@shikijs/langs/python')) },
  { id: 'ruby', aliases: ['rb'], load: wrap(() => import('@shikijs/langs/ruby')) },
  { id: 'php', load: wrap(() => import('@shikijs/langs/php')) },
  { id: 'lua', load: wrap(() => import('@shikijs/langs/lua')) },
  { id: 'perl', load: wrap(() => import('@shikijs/langs/perl')) },
  { id: 'r', load: wrap(() => import('@shikijs/langs/r')) },
  { id: 'elixir', load: wrap(() => import('@shikijs/langs/elixir')) },
  { id: 'erlang', aliases: ['erl'], load: wrap(() => import('@shikijs/langs/erlang')) },
  { id: 'dart', load: wrap(() => import('@shikijs/langs/dart')) },
  { id: 'scala', load: wrap(() => import('@shikijs/langs/scala')) },
  { id: 'haskell', aliases: ['hs'], load: wrap(() => import('@shikijs/langs/haskell')) },
  { id: 'ocaml', load: wrap(() => import('@shikijs/langs/ocaml')) },
  { id: 'clojure', aliases: ['clj'], load: wrap(() => import('@shikijs/langs/clojure')) },
  { id: 'julia', aliases: ['jl'], load: wrap(() => import('@shikijs/langs/julia')) },
  { id: 'nix', load: wrap(() => import('@shikijs/langs/nix')) },
  { id: 'viml', aliases: ['vim', 'vimscript'], load: wrap(() => import('@shikijs/langs/viml')) },
  { id: 'gdscript', aliases: ['gd'], load: wrap(() => import('@shikijs/langs/gdscript')) },
  { id: 'groovy', load: wrap(() => import('@shikijs/langs/groovy')) },

  // Shell, build & infra
  { id: 'shellscript', aliases: ['bash', 'sh', 'shell', 'zsh'], load: wrap(() => import('@shikijs/langs/shellscript')) },
  { id: 'shellsession', aliases: ['console'], load: wrap(() => import('@shikijs/langs/shellsession')) },
  { id: 'fish', load: wrap(() => import('@shikijs/langs/fish')) },
  { id: 'nushell', aliases: ['nu'], load: wrap(() => import('@shikijs/langs/nushell')) },
  { id: 'powershell', aliases: ['ps', 'ps1', 'pwsh'], load: wrap(() => import('@shikijs/langs/powershell')) },
  { id: 'bat', aliases: ['batch', 'cmd'], load: wrap(() => import('@shikijs/langs/bat')) },
  { id: 'docker', aliases: ['dockerfile'], load: wrap(() => import('@shikijs/langs/docker')) },
  { id: 'terraform', aliases: ['tf', 'tfvars'], load: wrap(() => import('@shikijs/langs/terraform')) },
  { id: 'hcl', load: wrap(() => import('@shikijs/langs/hcl')) },
  { id: 'bicep', load: wrap(() => import('@shikijs/langs/bicep')) },
  { id: 'nginx', load: wrap(() => import('@shikijs/langs/nginx')) },
  { id: 'sql', load: wrap(() => import('@shikijs/langs/sql')) },
  { id: 'make', aliases: ['makefile'], load: wrap(() => import('@shikijs/langs/make')) },
  { id: 'cmake', load: wrap(() => import('@shikijs/langs/cmake')) },
  { id: 'just', aliases: ['justfile'], load: wrap(() => import('@shikijs/langs/just')) },
  { id: 'awk', load: wrap(() => import('@shikijs/langs/awk')) },
];

export const bundledLanguagesInfo: LangsRegistry['bundledLanguagesInfo'] = CURATED_LANGS.map(({ id, aliases }) =>
  aliases ? { id, aliases } : { id }
);

export const bundledLanguages: LangsRegistry['bundledLanguages'] = Object.fromEntries(
  CURATED_LANGS.map(({ id, load }) => [id, load])
);

export const curatedShikiLangs: LangsRegistry = {
  bundledLanguagesInfo,
  bundledLanguages,
};

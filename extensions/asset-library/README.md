# Asset Library

An optional stdio MCP server for finding and importing CC0 assets into game projects.
In Durango Code, enable **Settings → Skills & MCPs → MCPs → Asset Library**.
Then ask an agent in a writable project to use the asset library. For example,
“Find a wooden table on Poly Haven and import the 1K model with textures.”

The toggle starts off. It applies to new turns and an already loaded server exits
when disabled. No catalog, asset files or provider keys ship with the app.
Queries go to the selected providers when the agent searches. Specify a source
to search just that provider. No project files are uploaded.

## Standalone use

Install the dependencies here with `bun install`. Connect your MCP client to
`node /absolute/path/to/asset-library.mjs /absolute/project/path` (Node 22+).
The default output root is the current working directory.

- `search_assets` takes `query`, optional `kind` (model, material, hdri), optional
  `source` (polyhaven, ambientcg, sketchfab) and optional `limit` (1–20).
- `import_asset` takes a result's `source` and `id` plus an optional `resolution`
  (1k by default, 2k or 4k where available). Imports go to
  `assets/<source>-<id>-<resolution>/` without replacing existing directories.
  Every import includes a local `credits.json` with source, author, license and file list.
  Downloads are limited to 128 MiB per import.

[Poly Haven](https://polyhaven.com/our-api) provides glTF models and materials
with their companion files, plus HDR environments. [ambientCG](https://ambientcg.com/)
provides JPEG texture maps. [Sketchfab](https://sketchfab.com/developers/download-api)
results link to the model for a signed-in download on Sketchfab.

## Removal

The extension has no imports from the desktop app. Desktop integration consists of
the Forge entry and resource, a local switch and IPC bindings, and the server
descriptor added at turn startup. Dropping those hooks and the package leaves
ordinary project files usable offline. No runtime loader or project migration
is needed.

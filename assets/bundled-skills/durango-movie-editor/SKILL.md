---
name: durango-movie-editor
description: Edit Creator Studio Movie Editor canvases locally with Remotion 4 and publish renders back live. Use when the user wants to inspect, pull, edit, caption, splice, add motion graphics to, preview, render, or publish videos from their Durango Creator Studio Movie Editor canvases (via the built-in `orion` MCP tools or `durango-code movie`).
---

# Creator Studio Movie Editor (Local Remotion Workflow)

Durango Code exposes the signed-in user's Creator Studio Movie Editor canvases directly through the built-in `orion` MCP server (`list_movie_canvases`, `get_movie_canvas`, `create_movie_canvas`, `pull_movie_canvas`, `apply_movie_canvas_ops`, `publish_movie_render`) as well as the `durango-code movie` CLI.

Pull a canvas to get a self-contained local Remotion 4 workspace with all downloadable media in `public/media/`, edit with full local CPU/GPU speed and `ffmpeg`/`ffprobe`, verify visually, and publish finished renders straight back onto the live canvas.

When starting from a Durango Ads campaign, use the Durango connector's `studio_campaigns` action `canvas` to get the exact editable copy after all shots are ready. Use the returned canvas URL for subsequent calls. Campaign MP4 export continues to use the saved storyboard.

Fresh pulls use the timeline in `canvas.json` for trims, still durations, muted clips, music, voiceover, titles, captions and logo. Inspect any custom transitions in the local composition. To change the global logo on the canvas, apply `project.set` with `logoShotId` set to a ready board image ID or `null`. Respect local edits when updating an older starter.

## 1. Inspect and pull a canvas

Start by discovering the target canvas and pulling it locally:

- Call `list_movie_canvases` to see available canvases (ids, shot/clip counts, durations, URLs).
- Call `get_movie_canvas` (`canvasId`, a pasted `https://durango.sh/studio/movie-editor/<id>` link, or `"latest"`) to inspect shots, timeline clips, audio clips, groups, and assets.
- Call `pull_movie_canvas` (`canvasId` optional — accepts a raw id, a `durango.sh/studio/movie-editor/<id>` link, or `"latest"`; optional `dir`, defaults to `~/.durango/movies/<slug>-<shortId>`).
  - Scaffolds a Remotion 4 project (`package.json`, `remotion.config.ts`, `tsconfig.json`, `src/index.ts`, `src/Root.tsx`, `src/Cut.tsx`, `public/media/`, `out/`) without overwriting existing edits unless `resetTemplate: true`.
  - Incrementally downloads media into `public/media/` and skips unchanged files on re-pull (pass `force: true` to re-download).
  - Writes `canvas.json` (project state + local media map) and `.durango-movie.json` (canvas link & sync manifest).
- CLI equivalent: `durango-code movie pull [canvasId] [--dir <path>]`.

Install dependencies inside the pulled workspace before rendering (Node/`npm` works everywhere; `bun install` is fine when available):

```bash
cd "<workspaceDir>"
npm install
```

## 2. Probe media before writing timeline code

Never guess durations, frame rates, dimensions, or audio presence—measure every asset in `public/media/` with `ffprobe` first:

```bash
ffprobe -v error -show_entries format=duration:stream=index,codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels -of json public/media/<file>.mp4
```

Helpful analysis passes before editing:

- **Silence detection** (find pauses for jump cuts or pacing):
  ```bash
  ffmpeg -i public/media/<file>.mp4 -af silencedetect=noise=-35dB:d=0.4 -f null - 2>&1 | grep silence_
  ```
- **Scene change detection** (find visual cut points):
  ```bash
  ffmpeg -i public/media/<file>.mp4 -vf "select='gt(scene,0.35)',showinfo" -f null - 2>&1 | grep pts_time
  ```
- **Audio loudness / peaks** (normalize mix levels or align cuts to beats):
  ```bash
  ffmpeg -i public/media/<file>.mp4 -af ebur128=peak=true -f null - 2>&1 | tail -n 20
  ```
- **Optional transcription / word timestamps**: if adding animated captions, extract a lightweight 16 kHz mono WAV (`ffmpeg -i input.mp4 -ar 16000 -ac 1 -c:a pcm_s16le out/audio.wav`) and transcribe with whatever local tool or API is available in the user's environment, then feed word-level timestamps into `@remotion/captions`.

## 3. Remotion 4 editing best practices

Follow Remotion's deterministic rendering rules so previews and final MP4s match frame-for-frame:

- **Pure frame-driven animations**: derive every animation from `useCurrentFrame()` and `useVideoConfig()`. Never use CSS transitions/keyframes, `setTimeout`, `requestAnimationFrame`, or `Date.now()`.
- **Motion math**: use `interpolate(frame, [inStart, inEnd], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })` and `spring({ frame, fps, config: { damping: 200 } })`.
- **Media components**:
  - Use `<OffthreadVideo>` (not `<Video>`) for frame-accurate, reliable local rendering.
  - Use `<Img>` and `<Audio>` with `staticFile("media/<filename>")` pointing to files in `public/media/`.
  - Set `trimBefore` / `trimAfter` (in frames, `Math.round(seconds * fps)`) for trims.
- **Transitions**: use `<TransitionSeries>` from `@remotion/transitions` (`fade()`, `slide()`, `wipe()`) when blending scenes; account for overlap frames in total composition duration.
- **Captions & typography**: install `@remotion/captions` for timed word/phrase captions and `@remotion/google-fonts` so fonts load deterministically before frames render.
- **Accurate `durationInFrames`**: compute `durationInFrames` in `src/Root.tsx` from probed asset durations and your exact edit list—never leave placeholder lengths that clip the end or add dead black tail frames.
- **Hardware acceleration**: keep `remotion.config.ts` free of software `swangle` overrides so Remotion uses the local GPU.

## 4. Fast partial-range rendering for long videos

Re-rendering a 10–20 minute video frame-by-frame in Chromium is slow and unnecessary when only specific intervals (intro, lower thirds, b-roll cutaways, callouts, outro) change. Instead, render only the modified frame ranges and splice them into the untouched source video:

1. **Render only the changed ranges** with `--frames=start-end` (matching the source video's resolution, fps, pixel format `yuv420p`, H.264 codec, and audio sample rate):
   ```bash
   npx remotion render src/index.ts Cut out/part-intro.mp4 --frames=0-299 --pixel-format=yuv420p
   npx remotion render src/index.ts Cut out/part-callout.mp4 --frames=5400-5699 --pixel-format=yuv420p
   ```
2. **Extract untouched spans** from the source video (re-encoding only if needed to match codec/timebase/audio params cleanly at exact non-keyframe cut points; use `-c copy` when cutting on keyframes):
   ```bash
   ffmpeg -y -i public/media/source.mp4 -ss 10.0 -to 180.0 -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -r 30 -c:a aac -ar 48000 -ac 2 out/part-body-1.mp4
   ```
3. **Concatenate segments** with `ffmpeg` concat demuxer:
   ```bash
   cat <<'EOF' > out/concat.txt
   file 'part-intro.mp4'
   file 'part-body-1.mp4'
   file 'part-callout.mp4'
   EOF
   ffmpeg -y -f concat -safe 0 -i out/concat.txt -c copy out/render.mp4
   ```
4. Verify the spliced output's duration, A/V sync, and stream continuity with `ffprobe` and frame checks around every splice boundary.

## 5. Watch and validate before publishing

Never publish a render blind—always inspect frames visually and verify playback:

1. **Render key stills** at title cards, transitions, caption peaks, and the final frame:
   ```bash
   npx remotion still src/index.ts Cut out/check-0.png --frame=0
   npx remotion still src/index.ts Cut out/check-mid.png --frame=90
   ```
   Or grab frames from the final MP4 with `ffmpeg`:
   ```bash
   ffmpeg -y -ss 3.0 -i out/render.mp4 -frames:v 1 out/check-3s.png
   ```
   Open and inspect those PNGs directly to catch clipped text, wrong aspect ratios, overlapping captions, or blank frames.
2. **Interactive live scrubbing with Remotion Studio**:
   Launch Remotion Studio in the workspace so you or the user can scrub the timeline and verify timing/audio live:
   ```bash
   npx remotion studio
   ```
   When helpful, open the Studio URL in the built-in browser to inspect or share the local URL with the user so they can review before the final render. Stop the Studio server once review is complete.

## 6. Publish back to Creator Studio Movie Editor

Publish the verified `out/render.mp4` back to the user's canvas when they requested that upload.

- **MCP tool**: call `publish_movie_render`:
  - `filePath`: path to the rendered video (`.mp4`, `.mov`, `.webm`, or `.mkv`).
  - `canvasId`: optional — omitted by default to auto-discover from `.durango-movie.json` in or above `filePath`'s folder (falling back to `"latest"`).
  - `name`: optional display name for the new shot.
  - `place`:
    - `"board"` (default): add the rendered video as a shot on the canvas board without altering the current cut.
    - `"cut_end"`: add the shot and append it to the end of the timeline cut.
    - `"replace_cut"`: add the shot and replace the timeline cut with it.
  - `expectedRevision`: optional optimistic concurrency guard.
  - **Large files / slow internet**: uploads stream directly to object storage in retried 16 MiB multipart chunks with no overall time cap. If an upload takes longer than ~2 minutes, `publish_movie_render` keeps uploading in the background and returns a `jobId` with live progress — call `publish_movie_render` again with `{ jobId }` until it finishes instead of downscaling or lowering quality.
- **CLI equivalent**: `durango-code movie publish out/render.mp4 [--place board|cut_end|replace_cut] [--name "..."]`.
- **Direct canvas metadata/ops**: for lightweight renames or timeline/shot mutations without rendering a new video, call `apply_movie_canvas_ops` (`canvasId`, `name`, `ops`, `expectedRevision`).

---
name: durango-movie-editor
description: Inspect, edit, preview and render Durango Movie Editor canvases locally with Remotion. Publish a render when requested.
---

# Movie Editor

## Identify the cut

- Pass a canvas link or ID to `get_movie_canvas`. Use `list_movie_canvases` if the target is unclear. For a finished Studio campaign, `studio_campaigns` action `canvas` creates or reopens an editable copy. The campaign keeps its own storyboard.
- For a requested rename or timeline change, use `apply_movie_canvas_ops` with the canvas ID and `expectedRevision`. Resolve conflicts against the latest state.
- For local edits, use `pull_movie_canvas` or `durango-code movie pull <id>`. Check unavailable media and preserve local edits. Resetting the template overwrites edited files.

## Edit and render

Inspect `canvas.json`, `public/media/`, `src/Root.tsx` and `src/Cut.tsx`. Verify which clips and audio the composition actually includes. The CLI starter can have an empty clip list. Use `ffprobe` to check source dimensions, frame rate, duration and audio. Use the project's package manager and installed Remotion tools for the steps you need.

- Drive animation from Remotion frames. Account for trims, transition overlaps, stills, muted clips, captions and audio when calculating the final frame.
- Prefer local transcription for captions. Send media to an external service only when authorized.
- Preserve source quality. For partial renders, map the entire output timeline including the unchanged tail. Match stream parameters, check keyframe boundaries and verify every join. Render the full composition if the segments cannot be joined accurately.
- Inspect the rendered file at the opening, transitions, caption changes and final frame. Check playback, duration, audio sync and any missing or clipped content. Deliver the local file for a local render request.

## Publish when requested

Verify the canvas ID against `.durango-movie.json` or the user's link. Pass that ID and the verified file path to `publish_movie_render`. The default `board` placement adds a shot without changing the cut. Use `cut_end` or `replace_cut` only for a requested append or replacement. Include `expectedRevision` for timeline changes.

If the upload returns a `jobId`, poll `publish_movie_render` with that ID. Keep the original quality and avoid starting a duplicate upload. Verify the returned shot and placement on the intended canvas.

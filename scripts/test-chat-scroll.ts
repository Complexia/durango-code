import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  captureScrollAnchor,
  elementTopInScrollContent,
  isProgrammaticScrollMatch,
  resolveRestoredScrollTop,
  resolveTranscriptWindowStart,
} from '../src/app/chatScroll';

type FakeMessageSpec = {
  id: string;
  topInContent: number;
  height: number;
  /** Simulates CSS transform (e.g. message-in translateY(8px)) shifting getBoundingClientRect only. */
  transformY?: number;
};

const makeFakeScrollContainer = ({
  scrollTop,
  scrollHeight,
  clientHeight = 800,
  containerTop = 100,
  containerClientTop = 0,
  messages,
}: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight?: number;
  containerTop?: number;
  containerClientTop?: number;
  messages: FakeMessageSpec[];
}) => {
  const rootParent = {
    offsetTop: 0,
    clientTop: 0,
    offsetParent: null,
  };

  const container = {
    scrollTop,
    scrollHeight,
    clientHeight,
    offsetTop: containerTop,
    clientTop: containerClientTop,
    offsetParent: rootParent,
    getBoundingClientRect: () => ({
      top: containerTop,
      bottom: containerTop + clientHeight,
      height: clientHeight,
    }),
    _nodes: [] as unknown[],
    querySelectorAll: (selector: string) => {
      assert.equal(selector, '[data-message-id]');
      return container._nodes;
    },
    querySelector: (selector: string) => {
      const match = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (!match) return null;
      const wanted = match[1].replace(/\\(.)/g, '$1');
      return (
        container._nodes.find(
          (node) => (node as { dataset: { messageId: string } }).dataset.messageId === wanted
        ) ?? null
      );
    },
  };

  container._nodes = messages.map((spec) => ({
    dataset: { messageId: spec.id },
    offsetTop: containerTop + containerClientTop + spec.topInContent,
    offsetHeight: spec.height,
    clientTop: 0,
    offsetParent: rootParent,
    getBoundingClientRect: () => {
      const visualTop = containerTop + containerClientTop + spec.topInContent - container.scrollTop + (spec.transformY ?? 0);
      return {
        top: visualTop,
        bottom: visualTop + spec.height,
        height: spec.height,
      };
    },
  }));

  return container as unknown as HTMLElement;
};

// 1. Capture topmost visible message anchor & ignore empty 0-height messages
{
  const container = makeFakeScrollContainer({
    scrollTop: 1500,
    scrollHeight: 5000,
    messages: [
      { id: 'm1', topInContent: 24, height: 600 },
      { id: 'm2', topInContent: 640, height: 500 },
      { id: 'm3-empty', topInContent: 1156, height: 0 },
      { id: 'm4', topInContent: 1156, height: 900 },
      { id: 'm5', topInContent: 2072, height: 1200 },
    ],
  });

  const anchor = captureScrollAnchor(container);
  assert.deepEqual(anchor, { messageId: 'm4', offset: 1156 - 1500 });
}

// 2. Layout offset ignores CSS message-in translateY(8px) transform
{
  const container = makeFakeScrollContainer({
    scrollTop: 500,
    scrollHeight: 3000,
    messages: [
      { id: 'm1', topInContent: 24, height: 400, transformY: 8 },
      { id: 'm2', topInContent: 440, height: 800, transformY: 8 },
    ],
  });
  const m2 = container.querySelector<HTMLElement>('[data-message-id="m2"]')!;
  assert.equal(elementTopInScrollContent(m2, container), 440);
  const anchor = captureScrollAnchor(container);
  assert.deepEqual(anchor, { messageId: 'm2', offset: -60 });
}

// 3. Restore lands on exact same message spot when height ABOVE changes on remount
{
  // Original view: user was reading 344px into m4 (scrollTop = 1500, m4 top = 1156)
  const saved = {
    top: 1500,
    pinned: false,
    anchor: { messageId: 'm4', offset: -344 },
  };

  // Remount case A: earlier runs collapsed/folded by 700px -> m4 is now at y = 456
  const remountShrunkAbove = makeFakeScrollContainer({
    scrollTop: 0,
    scrollHeight: 4300,
    messages: [
      { id: 'm1', topInContent: 24, height: 200 },
      { id: 'm2', topInContent: 240, height: 200 },
      { id: 'm4', topInContent: 456, height: 900 },
    ],
  });
  assert.equal(resolveRestoredScrollTop(remountShrunkAbove, saved), 456 + 344);

  // Remount case B: async image / Mermaid diagram above expanded by 600px -> m4 is now at y = 1756
  const remountGrewAbove = makeFakeScrollContainer({
    scrollTop: 0,
    scrollHeight: 5600,
    messages: [
      { id: 'm1', topInContent: 24, height: 1200 },
      { id: 'm2', topInContent: 1240, height: 500 },
      { id: 'm4', topInContent: 1756, height: 900 },
    ],
  });
  assert.equal(resolveRestoredScrollTop(remountGrewAbove, saved), 1756 + 344);
}

// 4. Restore clamps offset if the anchored message itself folded/shrank while away
{
  const remountFoldedSelf = makeFakeScrollContainer({
    scrollTop: 0,
    scrollHeight: 2000,
    messages: [{ id: 'm4', topInContent: 1000, height: 200 }],
  });
  // Previously scrolled 1200px into a 2000px live run; now folded to 200px tall.
  // Should keep the tail (last 40px) visible instead of scrolling 1000px past m4.
  assert.equal(
    resolveRestoredScrollTop(remountFoldedSelf, {
      top: 2200,
      pinned: false,
      anchor: { messageId: 'm4', offset: -1200 },
    }),
    1000 + (200 - 40)
  );
}

// 5. Pinned restores to scrollHeight; missing anchor falls back to saved top
{
  const container = makeFakeScrollContainer({
    scrollTop: 0,
    scrollHeight: 6400,
    messages: [{ id: 'm1', topInContent: 24, height: 6000 }],
  });
  assert.equal(resolveRestoredScrollTop(container, { top: 100, pinned: true, anchor: null }), 6400);
  assert.equal(
    resolveRestoredScrollTop(container, {
      top: 1850,
      pinned: false,
      anchor: { messageId: 'deleted-msg', offset: -100 },
    }),
    1850
  );
}

// 6. Programmatic scroll matching tolerates subpixel DPR rounding and rejects user scrolls
{
  assert.equal(isProgrammaticScrollMatch(1500, 1500), true);
  assert.equal(isProgrammaticScrollMatch(1500.5, 1500), true);
  assert.equal(isProgrammaticScrollMatch(1499, 1500), true);
  assert.equal(isProgrammaticScrollMatch(1450, 1500), false);
  assert.equal(isProgrammaticScrollMatch(1500, null), false);
}

// 7. Transcript window start keeps saved anchor message mounted even if windowStartId was null
{
  const messages = Array.from({ length: 40 }, (_, index) => ({ id: `m${index}` }));
  assert.deepEqual(resolveTranscriptWindowStart(messages, 'm12', 'm15', 20), {
    windowStart: 12,
    windowStartId: 'm12',
  });
  assert.deepEqual(resolveTranscriptWindowStart(messages, null, 'm8', 20), {
    windowStart: 8,
    windowStartId: 'm8',
  });
  assert.deepEqual(resolveTranscriptWindowStart(messages, null, 'm25', 20), {
    windowStart: 20,
    windowStartId: null,
  });
  assert.deepEqual(resolveTranscriptWindowStart(messages, 'missing', null, 20), {
    windowStart: 20,
    windowStartId: null,
  });
}

// 8. Regression guard: .message must not use content-visibility: auto, which
// collapses offscreen messages to 120px on remount and breaks scroll restoration.
{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const threadCss = fs.readFileSync(path.join(__dirname, '../src/styles/thread.css'), 'utf8');
  assert.equal(
    /content-visibility\s*:\s*auto/.test(threadCss),
    false,
    'thread.css must not apply content-visibility: auto to transcript messages'
  );
}

console.log('test-chat-scroll: all assertions passed');

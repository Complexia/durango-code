import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  agentProviders,
  fallbackAgentModels,
  normalizeModelDescription,
  resolveModelDescription,
  withResolvedModelDescriptions,
  type AgentModel,
} from '../src/agentCatalog';
import {
  ModelInfoTooltip,
  ModelPickerPopover,
  ModelPickerRow,
} from '../src/app/ModelPickerPopover';
import {
  attachModelInfoTooltipEscapeListener,
  buildModelInfoTooltipId,
  computeModelInfoTooltipPosition,
  getActiveModelInfoTooltipId,
  INITIAL_MODEL_INFO_TOOLTIP_STATE,
  isInsideModelInfoTooltip,
  isTooltipAnchorVisible,
  MODEL_INFO_TOOLTIP_SELECTOR,
  modelInfoTooltipReducer,
  type ModelInfoTooltipAction,
  type ModelInfoTooltipState,
  type TooltipAnchorRect,
} from '../src/app/modelInfoTooltip';
import { buildAntigravityModelsFromAcpProbe } from '../src/main/antigravity-models-probe.js';
import { groupAntigravityModelRows } from '../src/main/models.js';

const noop = () => {};

// 1. Catalog description resolution: provider-discovered takes precedence,
//    falls back to built-in catalog descriptions for Antigravity and other
//    known models, and omits unknown models without descriptions.
{
  assert.equal(
    normalizeModelDescription('  Line 1\n\tLine 2\u0007  '),
    'Line 1 Line 2',
    'normalizeModelDescription collapses control characters and whitespace'
  );
  assert.equal(normalizeModelDescription('   '), undefined);
  assert.equal(normalizeModelDescription(null), undefined);

  const discoveredNeon: AgentModel = {
    id: 'antigravity:gemini-4-neon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Neon',
    slug: 'gemini-4-neon',
    description: '  Provider-supplied Neon description\n',
  };
  assert.equal(
    resolveModelDescription(discoveredNeon),
    'Provider-supplied Neon description',
    'discovered provider description takes precedence over built-in catalog'
  );

  // Built-in Antigravity models resolve cleanly even when provider metadata omits description.
  const antigravityCases: Array<[string, string, RegExp]> = [
    ['antigravity:gemini-4-neon', 'gemini-4-neon', /Neon|Gemini 4/i],
    ['antigravity:gemini-4-hydrogen', 'gemini-4-hydrogen', /Gemini 4|reasoning/i],
    ['antigravity:gemini-4-carbon', 'gemini-4-carbon', /Gemini 4|everyday/i],
    ['antigravity:gemini-helium', 'gemini-helium', /Gemini|lightweight/i],
    ['antigravity:gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon', /orchestrator/i],
    ['antigravity:gemini-pro-orchestrator', 'gemini-pro-orchestrator', /single-agent|plan-and-execute/i],
    ['antigravity:gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-argon', /orchestrator/i],
    ['antigravity:gemini-pro-orchestrator-custom', 'gemini-pro-orchestrator-custom', /orchestrator/i],
    ['antigravity:claude-sonnet-5-5', 'claude-sonnet-5-5', /Claude Sonnet 5\.5.*Antigravity/i],
    ['antigravity:claude-opus-5-5', 'claude-opus-5-5', /Claude Opus 5\.5.*Antigravity/i],
    // Legacy effort-suffixed Antigravity model id falls back to its base family description.
    ['antigravity:gemini-4-neon-xhigh', 'gemini-4-neon-xhigh', /Gemini 4/i],
  ];
  for (const [id, slug, pattern] of antigravityCases) {
    const resolved = resolveModelDescription({ id, providerId: 'antigravity', slug });
    assert.ok(resolved, `expected built-in description for ${id}`);
    assert.match(resolved, pattern, `built-in description for ${id} should match ${pattern}`);
  }

  // Unsuffixed gemini-pro-orchestrator describes configurable planner/executor settings, not Carbon.
  const genericOrchestratorDesc = resolveModelDescription({
    id: 'antigravity:gemini-pro-orchestrator',
    providerId: 'antigravity',
    slug: 'gemini-pro-orchestrator',
  });
  assert.ok(genericOrchestratorDesc);
  assert.doesNotMatch(
    genericOrchestratorDesc,
    /Carbon/i,
    'unsuffixed antigravity orchestrator description must not hardcode Carbon'
  );

  // Unknown model without a discovered description returns undefined.
  assert.equal(
    resolveModelDescription({
      id: 'opencode:custom/unknown-model',
      providerId: 'opencode',
      slug: 'custom/unknown-model',
    }),
    undefined
  );

  // withResolvedModelDescriptions preserves discovered text and strips whitespace-only descriptions.
  const enriched = withResolvedModelDescriptions([
    discoveredNeon,
    {
      id: 'antigravity:gemini-4-carbon',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Gemini 4 Carbon',
      slug: 'gemini-4-carbon',
      description: '   ',
    },
    {
      id: 'opencode:custom/no-desc',
      providerId: 'opencode',
      providerLabel: 'OpenCode',
      label: 'No Desc',
      slug: 'custom/no-desc',
      description: '   ',
    },
  ]);
  assert.equal(enriched[0]?.description, 'Provider-supplied Neon description');
  assert.ok(enriched[1]?.description && /Gemini 4/i.test(enriched[1].description));
  assert.equal('description' in (enriched[2] ?? {}), false);
}

// 2. ModelPickerPopover renders subtle info buttons even when a model has no
//    status badge, no shortcut, and no mark dot — and never nests <button> in <button>.
{
  const plainAntigravityModels: AgentModel[] = [
    {
      id: 'antigravity:gemini-4-neon',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Gemini 4 Neon',
      slug: 'gemini-4-neon',
    },
    {
      id: 'antigravity:gemini-4-hydrogen',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Gemini 4 Hydrogen',
      slug: 'gemini-4-hydrogen',
    },
    {
      id: 'antigravity:gemini-4-carbon',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Gemini 4 Carbon',
      slug: 'gemini-4-carbon',
    },
    {
      id: 'antigravity:gemini-pro-orchestrator-neon',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Orchestrator (Neon)',
      slug: 'gemini-pro-orchestrator-neon',
    },
    {
      id: 'antigravity:claude-sonnet-5-5',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Claude Sonnet 5.5',
      slug: 'claude-sonnet-5-5',
    },
    {
      id: 'antigravity:claude-opus-5-5',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Claude Opus 5.5',
      slug: 'claude-opus-5-5',
    },
    {
      id: 'antigravity:mystery-no-desc',
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: 'Mystery Model',
      slug: 'mystery-no-desc',
    },
  ];

  const html = renderToStaticMarkup(
    <ModelPickerPopover
      providers={agentProviders}
      models={plainAntigravityModels}
      activeProviderId="antigravity"
      onActiveProviderChange={noop}
      search=""
      onSearchChange={noop}
      selectedModelId="antigravity:gemini-4-neon"
      onSelect={noop}
    />
  );

  // Every known Antigravity model gets an accessible info button even without badges/shortcuts.
  for (const label of [
    'Gemini 4 Neon',
    'Gemini 4 Hydrogen',
    'Gemini 4 Carbon',
    'Orchestrator (Neon)',
    'Claude Sonnet 5.5',
    'Claude Opus 5.5',
  ]) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      html,
      new RegExp(`<button[^>]*class="model-row-info-btn"[^>]*aria-label="About ${escaped}"`),
      `expected info button for ${label} even with no status badge`
    );
  }
  assert.doesNotMatch(
    html,
    /aria-label="About Mystery Model"/,
    'model without discovered or built-in description must not render an info button'
  );
  assert.doesNotMatch(html, /<select\b/i, 'model picker must never use native <select>');

  // Verify valid HTML: no <button> nested inside another <button>.
  let buttonDepth = 0;
  let maxButtonDepth = 0;
  for (const token of html.matchAll(/<\/?button\b/gi)) {
    if (token[0].startsWith('</')) {
      buttonDepth -= 1;
    } else {
      buttonDepth += 1;
      maxButtonDepth = Math.max(maxButtonDepth, buttonDepth);
    }
  }
  assert.equal(maxButtonDepth, 1, 'info button must be a sibling, never nested inside the row select <button>');
  assert.equal(buttonDepth, 0, 'all <button> tags must balance cleanly');

  // Model-stable DOM IDs are collision-free and independent of array index.
  const idColon = buildModelInfoTooltipId('base', 'fx:a/b');
  const idSlash = buildModelInfoTooltipId('base', 'fx/a:b');
  assert.notEqual(idColon, idSlash, 'distinct model IDs produce distinct tooltip DOM IDs');
  assert.match(idColon, /^[A-Za-z0-9_-]+$/, 'sanitized tooltip DOM ID contains only valid id characters');
}

// 3. Interactive tooltip state machine:
//    - independent focus/hover/pin tracking (hovering Carbon then leaving restores focused Neon!)
//    - click-pin survives blur & hover-leave, second click toggles closed
//    - live model disappearance (`prune`) dismisses the active tooltip
//    - row & tooltip event handlers never call onSelect and stop click-through
{
  const neonId = 'antigravity:gemini-4-neon';
  const carbonId = 'antigravity:gemini-4-carbon';
  const anchor: TooltipAnchorRect = { top: 200, bottom: 226, left: 480, right: 506, width: 26, height: 26 };

  let state: ModelInfoTooltipState = INITIAL_MODEL_INFO_TOOLTIP_STATE;
  state = modelInfoTooltipReducer(state, { type: 'hover-enter', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);

  // Hover leave closes a hover-opened tooltip.
  state = modelInfoTooltipReducer(state, { type: 'hover-leave', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), null);

  // Keyboard focus opens Neon's tooltip; hovering Carbon previews Carbon;
  // moving pointer away from Carbon immediately restores Neon's focused tooltip!
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'hover-enter', modelId: carbonId });
  assert.equal(
    getActiveModelInfoTooltipId(state),
    carbonId,
    'hovering Carbon while Neon is focused shows Carbon'
  );
  state = modelInfoTooltipReducer(state, { type: 'hover-leave', modelId: carbonId });
  assert.equal(
    getActiveModelInfoTooltipId(state),
    neonId,
    'leaving Carbon restores Neon because Neon still holds keyboard focus'
  );

  // Hovering and leaving the same focused button preserves focus ownership.
  state = modelInfoTooltipReducer(state, { type: 'hover-enter', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'hover-leave', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);

  // Escape immediately dismisses tooltip across all channels.
  state = modelInfoTooltipReducer(state, { type: 'escape' });
  assert.equal(getActiveModelInfoTooltipId(state), null);

  // Re-focus then blur closes tooltip.
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'blur', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), null);

  // Click-pin survives hover-leave and blur (e.g., clicking inside tooltip to select text),
  // and a second click on the same button toggles it closed even if still focused/hovered.
  state = modelInfoTooltipReducer(state, { type: 'hover-enter', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'hover-leave', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'blur', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId, 'pinned tooltip stays open after hover-leave & blur');
  // Re-entering and clicking toggles closed completely.
  state = modelInfoTooltipReducer(state, { type: 'hover-enter', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), null, 'second click closes pinned tooltip');

  // Focusing another model while Neon is pinned switches to keyboard focus cleanly.
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: carbonId });
  assert.equal(getActiveModelInfoTooltipId(state), carbonId);

  // Live model disappearance (`prune`) dismisses the tooltip if its model leaves visibleModels.
  state = modelInfoTooltipReducer(state, { type: 'dismiss' });
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'prune', validModelIds: new Set([carbonId]) });
  assert.equal(
    getActiveModelInfoTooltipId(state),
    null,
    'removing the active model from visibleModels dismisses its tooltip'
  );
  assert.equal(state.pinnedModelId, null);
  assert.equal(state.focusedModelId, null);
  assert.equal(state.hoveredModelId, null);

  // Pruning a disappeared pinned model falls back to a still-valid focused model.
  state = modelInfoTooltipReducer(state, { type: 'focus', modelId: carbonId });
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  assert.equal(getActiveModelInfoTooltipId(state), neonId);
  state = modelInfoTooltipReducer(state, { type: 'prune', validModelIds: new Set([carbonId]) });
  assert.equal(
    getActiveModelInfoTooltipId(state),
    carbonId,
    'pruning a disappeared pinned model preserves a still-present focused model'
  );

  // Dismiss clears any open tooltip.
  state = modelInfoTooltipReducer(state, { type: 'click-toggle', modelId: neonId });
  state = modelInfoTooltipReducer(state, { type: 'dismiss' });
  assert.equal(getActiveModelInfoTooltipId(state), null);

  // Verify ModelPickerRow event handlers directly: interacting with the info button
  // triggers tooltip actions, stops propagation, and NEVER selects the model!
  const neonModel = fallbackAgentModels.find((m) => m.id === neonId)!;
  const ProviderIcon = agentProviders.find((p) => p.id === 'antigravity')!.icon;
  const neonTooltipId = buildModelInfoTooltipId('tip', neonId);
  let selectCalls = 0;
  const actions: ModelInfoTooltipAction[] = [];

  const closedRowElement = ModelPickerRow({
    model: neonModel,
    providerIcon: ProviderIcon,
    selected: false,
    installable: false,
    disabled: false,
    marked: false,
    description: neonModel.description,
    tooltipId: neonTooltipId,
    infoOpen: false,
    onSelect: () => {
      selectCalls += 1;
    },
    onTooltipAction: (action) => actions.push(action),
  });

  const children = React.Children.toArray(closedRowElement.props.children) as React.ReactElement[];
  const selectBtn = children[0];
  const infoBtn = children[1];
  assert.ok(selectBtn && infoBtn, 'row renders select button and sibling info button');
  assert.equal(infoBtn.props['aria-describedby'], undefined, 'closed info button omits aria-describedby');

  let clickPrevented = false;
  let clickStopped = false;
  infoBtn.props.onMouseEnter();
  infoBtn.props.onFocus();
  infoBtn.props.onClick({
    preventDefault: () => {
      clickPrevented = true;
    },
    stopPropagation: () => {
      clickStopped = true;
    },
  });
  assert.equal(selectCalls, 0, 'hovering, focusing, or clicking the info trigger must never select the model');
  assert.equal(clickPrevented, true, 'info button click prevents default');
  assert.equal(clickStopped, true, 'info button click stops propagation');
  assert.deepEqual(
    actions.map((a) => a.type),
    ['hover-enter', 'focus', 'click-toggle']
  );

  // Open row wires aria-describedby to the model-stable tooltip id, and Escape stops propagation.
  const openRowElement = ModelPickerRow({
    model: neonModel,
    providerIcon: ProviderIcon,
    selected: false,
    installable: false,
    disabled: false,
    marked: false,
    description: neonModel.description,
    tooltipId: neonTooltipId,
    infoOpen: true,
    onSelect: () => {
      selectCalls += 1;
    },
    onTooltipAction: (action) => actions.push(action),
  });
  const openInfoBtn = (React.Children.toArray(openRowElement.props.children) as React.ReactElement[])[1];
  assert.equal(openInfoBtn.props['aria-describedby'], neonTooltipId);

  let escPrevented = false;
  let escStopped = false;
  openInfoBtn.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => {
      escPrevented = true;
    },
    stopPropagation: () => {
      escStopped = true;
    },
  });
  assert.equal(escPrevented, true, 'Escape on open info button prevents default');
  assert.equal(escStopped, true, 'Escape on open info button stops propagation so popover stays open');
  assert.equal(actions.at(-1)?.type, 'escape');
  assert.equal(selectCalls, 0);

  // Clicking the select button itself DOES select the model.
  selectBtn.props.onClick();
  assert.equal(selectCalls, 1);

  // ModelInfoTooltip renders pointer-aware role="tooltip" with data-model-info-tooltip="true"
  // and stops click/mousedown propagation so pinned tooltips never click through.
  const tooltipHtml = renderToStaticMarkup(
    <ModelInfoTooltip
      modelId={neonId}
      label="Gemini 4 Neon"
      description="Flagship Gemini 4 model for complex coding."
      tooltipId={neonTooltipId}
      fallbackAnchor={anchor}
    />
  );
  assert.match(tooltipHtml, new RegExp(`id="${neonTooltipId}"`));
  assert.match(tooltipHtml, /role="tooltip"/);
  assert.match(tooltipHtml, /data-model-info-tooltip="true"/);
  assert.match(tooltipHtml, /Gemini 4 Neon/);
  assert.match(tooltipHtml, /Flagship Gemini 4 model for complex coding\./);

  // Outside-click helper recognizes targets inside the portaled tooltip.
  assert.equal(
    isInsideModelInfoTooltip({
      closest: (selector: string) => (selector === MODEL_INFO_TOOLTIP_SELECTOR ? {} : null),
    } as unknown as EventTarget),
    true
  );
  assert.equal(
    isInsideModelInfoTooltip({
      closest: () => null,
    } as unknown as EventTarget),
    false
  );
  assert.equal(isInsideModelInfoTooltip(null), false);
}

// 4. Capture-phase Escape ordering: first Escape dismisses the open tooltip
//    without closing the picker; second Escape closes the picker.
{
  const captureListeners = new Set<(event: KeyboardEvent) => void>();
  const bubbleListeners = new Set<(event: KeyboardEvent) => void>();
  const fakeDoc = {
    addEventListener(
      _type: 'keydown',
      listener: (event: KeyboardEvent) => void,
      capture?: boolean | AddEventListenerOptions
    ) {
      if (capture) captureListeners.add(listener);
      else bubbleListeners.add(listener);
    },
    removeEventListener(
      _type: 'keydown',
      listener: (event: KeyboardEvent) => void,
      capture?: boolean | EventListenerOptions
    ) {
      if (capture) captureListeners.delete(listener);
      else bubbleListeners.delete(listener);
    },
    dispatchEscape() {
      let stopped = false;
      let prevented = false;
      const event = {
        key: 'Escape',
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      } as unknown as KeyboardEvent;
      for (const listener of [...captureListeners]) listener(event);
      if (!stopped) {
        for (const listener of [...bubbleListeners]) listener(event);
      }
      return { stopped, prevented };
    },
  };

  let pickerOpen = true;
  let tooltipOpen = true;
  fakeDoc.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') pickerOpen = false;
    },
    false
  );

  let detachTooltipEscape = attachModelInfoTooltipEscapeListener(fakeDoc, () => {
    tooltipOpen = false;
    detachTooltipEscape();
  });

  // 1st Escape: tooltip closes, picker stays open.
  const first = fakeDoc.dispatchEscape();
  assert.equal(first.prevented, true);
  assert.equal(first.stopped, true);
  assert.equal(tooltipOpen, false, 'first Escape dismisses open tooltip');
  assert.equal(pickerOpen, true, 'first Escape does not close the model picker');

  // 2nd Escape: picker closes.
  const second = fakeDoc.dispatchEscape();
  assert.equal(second.stopped, false);
  assert.equal(pickerOpen, false, 'second Escape closes the model picker');
}

// 5. Anchor visibility check + viewport collision & maxHeight clamping math.
{
  const listRect: TooltipAnchorRect = { top: 100, bottom: 400, left: 20, right: 420, width: 400, height: 300 };
  assert.equal(
    isTooltipAnchorVisible({
      anchor: { top: 150, bottom: 176, left: 380, right: 406, width: 26, height: 26 },
      viewportWidth: 1280,
      viewportHeight: 800,
      containerRect: listRect,
    }),
    true
  );
  assert.equal(
    isTooltipAnchorVisible({
      anchor: { top: 410, bottom: 436, left: 380, right: 406, width: 26, height: 26 },
      viewportWidth: 1280,
      viewportHeight: 800,
      containerRect: listRect,
    }),
    false,
    'anchor scrolled below list container triggers auto-dismiss'
  );
  assert.equal(
    isTooltipAnchorVisible({
      anchor: { top: -30, bottom: -4, left: 380, right: 406, width: 26, height: 26 },
      viewportWidth: 1280,
      viewportHeight: 800,
      containerRect: listRect,
    }),
    false,
    'anchor scrolled off top of viewport triggers auto-dismiss'
  );

  const rightFit = computeModelInfoTooltipPosition({
    anchor: { top: 200, bottom: 226, left: 400, right: 426, width: 26, height: 26 },
    tooltipWidth: 260,
    tooltipHeight: 72,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(rightFit.side, 'right');
  assert.equal(rightFit.left, 434);
  assert.ok(rightFit.top >= 10 && rightFit.top + 72 <= 790);
  assert.ok(rightFit.maxHeight <= 240);

  // Near right edge (e.g. right-aligned Settings popover): flips to left of button.
  const leftFlip = computeModelInfoTooltipPosition({
    anchor: { top: 200, bottom: 226, left: 1180, right: 1206, width: 26, height: 26 },
    tooltipWidth: 260,
    tooltipHeight: 72,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(leftFlip.side, 'left');
  assert.equal(leftFlip.left, 912);

  // Narrow viewport where neither right nor left fits: falls back above.
  const aboveFallback = computeModelInfoTooltipPosition({
    anchor: { top: 300, bottom: 326, left: 150, right: 176, width: 26, height: 26 },
    tooltipWidth: 260,
    tooltipHeight: 72,
    viewportWidth: 360,
    viewportHeight: 600,
  });
  assert.equal(aboveFallback.side, 'above');
  assert.equal(aboveFallback.top, 220);
  assert.ok(aboveFallback.left >= 10 && aboveFallback.left + 260 <= 350);

  // Near top of narrow viewport: falls back below and clamps inside viewport.
  const belowFallback = computeModelInfoTooltipPosition({
    anchor: { top: 20, bottom: 46, left: 150, right: 176, width: 26, height: 26 },
    tooltipWidth: 260,
    tooltipHeight: 72,
    viewportWidth: 360,
    viewportHeight: 600,
  });
  assert.equal(belowFallback.side, 'below');
  assert.equal(belowFallback.top, 54);

  // Very tall description on a short viewport: maxHeight clamps inside viewport bounds.
  const shortViewport = computeModelInfoTooltipPosition({
    anchor: { top: 90, bottom: 116, left: 400, right: 426, width: 26, height: 26 },
    tooltipWidth: 260,
    tooltipHeight: 600,
    viewportWidth: 1280,
    viewportHeight: 200,
  });
  assert.equal(shortViewport.side, 'right');
  assert.equal(shortViewport.maxHeight, 180);
  assert.ok(shortViewport.top >= 10 && shortViewport.top + shortViewport.maxHeight <= 190);
}

// 6. Antigravity ACP exact-vs-family description precedence is independent of catalog order.
{
  const makeSetup = (availableModels: Array<{ modelId: string; name: string; description: string }>) => ({
    configOptions: [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ],
    models: { availableModels },
  });

  const effortFirst = buildAntigravityModelsFromAcpProbe(
    makeSetup([
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', description: 'Effort-specific Neon text' },
      { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Exact family Neon text' },
    ]),
    new Map(),
    { fallbackGroupRows: groupAntigravityModelRows }
  );
  const exactFirst = buildAntigravityModelsFromAcpProbe(
    makeSetup([
      { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Exact family Neon text' },
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', description: 'Effort-specific Neon text' },
    ]),
    new Map(),
    { fallbackGroupRows: groupAntigravityModelRows }
  );
  assert.equal(
    effortFirst[0]?.description,
    'Exact family Neon text',
    'exact model ID description wins over earlier effort-suffixed alias'
  );
  assert.equal(
    exactFirst[0]?.description,
    'Exact family Neon text',
    'exact model ID description wins regardless of catalog order'
  );
}

console.log('model info tooltips tests passed');

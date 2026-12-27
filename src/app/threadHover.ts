const HOVER_CARD_DELAY_MS = 550;

// Reordering can detach and reinsert a keyed row without a mouseleave.
// Chromium still sends pointerover to the element now under the pointer.
// Watch only while this row's preview is pending or visible.
export const startThreadHover = (row: HTMLElement, show: () => void, hide: () => void) => {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const dismiss = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    window.clearTimeout(timer);
    hide();
  };
  const timer = window.setTimeout(() => {
    if (row.matches(':hover')) show();
    else dismiss();
  }, HOVER_CARD_DELAY_MS);

  const onPointerOver = (event: PointerEvent) => {
    if (!row.contains(event.target as Node)) dismiss();
  };
  const onScroll = (event: Event) => {
    // The transcript can scroll independently while an agent is working.
    if (event.target === window || (event.target as Node).contains(row)) dismiss();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') dismiss();
  };
  window.addEventListener('pointerover', onPointerOver, options);
  window.addEventListener('scroll', onScroll, options);
  window.addEventListener('keydown', onKeyDown, options);
  window.addEventListener('blur', dismiss, { signal: controller.signal });
  return dismiss;
};

import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';

export type ConfirmDialogTone = 'default' | 'danger';

export type ConfirmDialogCheckbox = {
  label: string;
  description?: string;
  defaultChecked?: boolean;
  disabled?: boolean;
  testId?: string;
};

export type ConfirmDialogOptions = {
  title: string;
  description?: React.ReactNode;
  detail?: string;
  customBody?: React.ReactNode;
  focusCancel?: boolean;
  checkbox?: ConfirmDialogCheckbox;
  confirmLabel?: string;
  /** Optional third action button rendered between Cancel and Confirm (e.g. "Discard"). */
  secondaryLabel?: string;
  secondaryTone?: ConfirmDialogTone;
  cancelLabel?: string;
  tone?: ConfirmDialogTone;
  testId?: string;
};

export type ConfirmDialogOutcome = 'confirm' | 'secondary' | 'cancel';

export type ConfirmDialogChoiceResult = {
  confirmed: boolean;
  checked: boolean;
};

type ConfirmDialogInternalResult = ConfirmDialogChoiceResult & {
  outcome: ConfirmDialogOutcome;
};

type ConfirmDialogRequest = {
  id: number;
  options: ConfirmDialogOptions;
  resolve: (result: ConfirmDialogInternalResult) => void;
};

type ConfirmDialogState = {
  queue: ConfirmDialogRequest[];
  enqueue: (options: ConfirmDialogOptions) => Promise<ConfirmDialogInternalResult>;
  settle: (confirmed: boolean, checked?: boolean, outcome?: ConfirmDialogOutcome) => void;
  cancelAll: () => void;
};

let nextDialogId = 1;

export const useConfirmDialog = create<ConfirmDialogState>((set, get) => ({
  queue: [],
  enqueue: (options) =>
    new Promise<ConfirmDialogInternalResult>((resolve) => {
      const request: ConfirmDialogRequest = { id: nextDialogId++, options, resolve };
      set((state) => ({ queue: [...state.queue, request] }));
    }),
  settle: (confirmed, checked = false, outcome) => {
    const [current, ...rest] = get().queue;
    if (!current) return;
    set({ queue: rest });
    const resolvedOutcome: ConfirmDialogOutcome = outcome ?? (confirmed ? 'confirm' : 'cancel');
    current.resolve({
      confirmed: resolvedOutcome === 'confirm',
      checked: Boolean(resolvedOutcome === 'confirm' && checked),
      outcome: resolvedOutcome,
    });
  },
  cancelAll: () => {
    const pending = get().queue;
    if (pending.length === 0) return;
    set({ queue: [] });
    for (const request of pending) request.resolve({ confirmed: false, checked: false, outcome: 'cancel' });
  },
}));

/**
 * Opens an in-app Tailwind confirmation modal and resolves to `true` when
 * confirmed or `false` when cancelled / dismissed. Concurrent calls queue
 * cleanly in FIFO order.
 */
export const confirmDialog = (options: ConfirmDialogOptions): Promise<boolean> =>
  useConfirmDialog
    .getState()
    .enqueue(options)
    .then((result) => result.confirmed);

/**
 * Same modal as `confirmDialog`, also returning whether the optional checkbox
 * was ticked when the user confirmed.
 */
export const confirmDialogWithChoice = (options: ConfirmDialogOptions): Promise<ConfirmDialogChoiceResult> =>
  useConfirmDialog
    .getState()
    .enqueue(options)
    .then(({ confirmed, checked }) => ({ confirmed, checked }));

/**
 * Opens a 3-way modal (e.g. Save / Discard / Cancel) and resolves to
 * `'confirm' | 'secondary' | 'cancel'`.
 */
export const confirmDialogThreeWay = (options: ConfirmDialogOptions): Promise<ConfirmDialogOutcome> =>
  useConfirmDialog
    .getState()
    .enqueue(options)
    .then((result) => result.outcome);

export type ConfirmModalProps = ConfirmDialogOptions & {
  onCancel: () => void;
  onSecondary?: () => void;
  onConfirm: (checked?: boolean) => void;
};

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  title,
  description,
  detail,
  customBody,
  focusCancel,
  checkbox,
  confirmLabel = 'Confirm',
  secondaryLabel,
  secondaryTone = 'default',
  cancelLabel = 'Cancel',
  tone = 'default',
  testId = 'confirm-dialog',
  onCancel,
  onSecondary,
  onConfirm,
}) => {
  const titleId = useId();
  const descriptionId = useId();
  const checkboxId = useId();
  const [checked, setChecked] = useState(Boolean(checkbox?.defaultChecked && !checkbox?.disabled));
  const checkboxRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const secondaryRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    (focusCancel ? cancelRef : confirmRef).current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancelRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const candidates: Array<HTMLElement | null> = [
          checkboxRef.current && !checkboxRef.current.disabled ? checkboxRef.current : null,
          cancelRef.current,
          secondaryRef.current,
          confirmRef.current,
        ];
        const focusables = candidates.filter((element): element is HTMLElement => element !== null);
        if (focusables.length < 2) return;
        const currentIndex = focusables.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        const nextIndex =
          currentIndex === -1
            ? event.shiftKey
              ? focusables.length - 1
              : 0
            : (currentIndex + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
        focusables[nextIndex]?.focus();
      }
    };

    // Capture phase so Escape closes only this modal and never leaks through to
    // underlying dialogs (e.g. ProjectPickerModal) or menus.
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      restoreFocusRef.current?.focus?.();
      restoreFocusRef.current = null;
    };
  }, [focusCancel]);

  const hasBody = Boolean(description) || Boolean(detail);
  const confirmButtonClass =
    tone === 'danger'
      ? 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-gradient-to-br from-[#ef5350] to-[#dc2626] px-4 py-2 text-[12px] font-medium text-white transition-[transform,box-shadow,opacity] duration-150 hover:-translate-y-px hover:shadow-[0_4px_14px_rgb(220_38_38_/_0.30)] active:translate-y-0 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 focus-visible:ring-offset-1 focus-visible:ring-offset-transparent'
      : 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[linear-gradient(135deg,var(--accent-strong),var(--accent-deep))] px-4 py-2 text-[12px] font-medium text-[var(--on-accent)] transition-[transform,box-shadow,opacity] duration-150 hover:-translate-y-px hover:shadow-[0_4px_14px_color-mix(in_srgb,var(--accent-deep)_30%,transparent)] active:translate-y-0 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-1 focus-visible:ring-offset-transparent';

  const content = (
    <div
      className="fixed inset-0 z-[1250] flex items-center justify-center bg-[rgb(8_8_10_/_0.62)] p-6 backdrop-blur-[4px] [-webkit-app-region:no-drag] animate-[modal-backdrop-in_160ms_var(--ease-out)_both]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={hasBody ? descriptionId : undefined}
        data-testid={testId}
        style={customBody ? { maxWidth: 'min(1080px, 94vw)' } : undefined}
        className="w-full max-w-[440px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[color-mix(in_srgb,var(--bg-elevated)_92%,var(--bg-base))] px-[22px] pb-[18px] pt-[22px] text-[var(--text-primary)] [box-shadow:var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)] backdrop-blur-xl animate-[modal-in_200ms_var(--ease-out)_both]"
      >
        <h2
          id={titleId}
          className="m-0 mb-1.5 text-[16px] font-bold leading-snug tracking-[-0.01em] text-[var(--text-primary)]"
        >
          {title}
        </h2>
        {hasBody && (
          <div id={descriptionId}>
            {description && (
              <p className="m-0 whitespace-pre-line text-[12.5px] leading-[1.45] text-[var(--text-muted)]">
                {description}
              </p>
            )}
            {detail && (
              <pre className="mt-3 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_72%,transparent)] px-3 py-2 font-[family-name:var(--font-mono)] text-[11.5px] leading-[1.5] text-[var(--text-secondary)]">
                {detail}
              </pre>
            )}
          </div>
        )}
        {customBody}
        {checkbox && (
          <label
            htmlFor={checkboxId}
            className={`mt-3.5 flex items-start gap-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_58%,transparent)] px-3 py-2.5 ${
              checkbox.disabled ? 'cursor-default opacity-70' : 'cursor-pointer hover:border-[var(--border-default)]'
            }`}
          >
            <input
              ref={checkboxRef}
              id={checkboxId}
              type="checkbox"
              data-testid={checkbox.testId ?? `${testId}-checkbox`}
              checked={checked}
              disabled={checkbox.disabled}
              onChange={(event) => setChecked(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer rounded border border-[var(--border-strong)] accent-[var(--accent)] disabled:cursor-not-allowed"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[12px] font-medium leading-[1.35] text-[var(--text-primary)]">
                {checkbox.label}
              </span>
              {checkbox.description && (
                <span className="mt-0.5 block text-[11px] leading-[1.4] text-[var(--text-muted)]">
                  {checkbox.description}
                </span>
              )}
            </span>
          </label>
        )}
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            data-testid={`${testId}-cancel`}
            className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-hover)] px-4 py-2 text-[12px] font-medium text-[var(--text-secondary)] transition-[background-color,color,transform] duration-150 hover:bg-[color-mix(in_srgb,var(--bg-hover)_82%,var(--text-primary)_18%)] hover:text-[var(--text-primary)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-1 focus-visible:ring-offset-transparent"
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          {secondaryLabel && onSecondary && (
            <button
              ref={secondaryRef}
              type="button"
              data-testid={`${testId}-secondary`}
              className={
                secondaryTone === 'danger'
                  ? 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-red-500/35 bg-red-500/15 px-4 py-2 text-[12px] font-medium text-red-200 transition-[background-color,color,transform] duration-150 hover:bg-red-500/25 hover:text-white active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 focus-visible:ring-offset-1 focus-visible:ring-offset-transparent'
                  : 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-hover)] px-4 py-2 text-[12px] font-medium text-[var(--text-secondary)] transition-[background-color,color,transform] duration-150 hover:bg-[color-mix(in_srgb,var(--bg-hover)_82%,var(--text-primary)_18%)] hover:text-[var(--text-primary)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-1 focus-visible:ring-offset-transparent'
              }
              onClick={onSecondary}
            >
              {secondaryLabel}
            </button>
          )}
          <button
            ref={confirmRef}
            type="button"
            data-testid={`${testId}-confirm`}
            className={confirmButtonClass}
            onClick={() => onConfirm(checked)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
};

export const ConfirmDialogHost: React.FC = () => {
  const active = useConfirmDialog((state) => state.queue[0] ?? null);
  const settle = useConfirmDialog((state) => state.settle);

  if (!active) return null;

  return (
    <ConfirmModal
      key={active.id}
      {...active.options}
      onCancel={() => settle(false, false, 'cancel')}
      onSecondary={active.options.secondaryLabel ? () => settle(false, false, 'secondary') : undefined}
      onConfirm={(checked) => settle(true, Boolean(checked), 'confirm')}
    />
  );
};

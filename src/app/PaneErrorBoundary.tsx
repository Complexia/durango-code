import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

export type PaneErrorFallbackProps = {
  name: string;
  error: unknown;
  compact?: boolean;
  onRetry: () => void;
};

const formatPaneErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name || 'Unexpected error';
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'An unexpected error occurred while rendering this view.';
};

export const PaneErrorFallback: React.FC<PaneErrorFallbackProps> = ({
  name,
  error,
  compact = false,
  onRetry,
}) => {
  const message = formatPaneErrorMessage(error);
  if (compact) {
    return (
      <div
        role="alert"
        data-testid="pane-error-boundary"
        data-pane-name={name}
        className="my-2 flex items-center gap-2.5 rounded-lg border border-red-400/25 bg-red-500/[0.08] px-3 py-2 text-[12.5px] text-[var(--text-primary)]"
      >
        <AlertTriangle size={14} className="shrink-0 text-red-400" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <span className="font-medium">{name} couldn&apos;t render.</span>{' '}
          <span className="text-[var(--text-secondary)]">{message}</span>
        </div>
        <button
          type="button"
          data-testid="pane-error-retry"
          onClick={onRetry}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-white/[0.12]"
        >
          <RotateCcw size={12} aria-hidden="true" />
          Retry
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid="pane-error-boundary"
      data-pane-name={name}
      className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[var(--text-primary)]"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-red-400/25 bg-red-500/10 text-red-400">
        <AlertTriangle size={18} aria-hidden="true" />
      </div>
      <div className="max-w-md space-y-1">
        <div className="text-[14px] font-semibold">{name} ran into a rendering error</div>
        <div className="break-words text-[12.5px] text-[var(--text-secondary)]">{message}</div>
      </div>
      <button
        type="button"
        data-testid="pane-error-retry"
        onClick={onRetry}
        className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.07] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-white/[0.13]"
      >
        <RotateCcw size={13} aria-hidden="true" />
        Retry
      </button>
    </div>
  );
};

export type PaneErrorBoundaryProps = {
  /** Human-readable panel name shown in the fallback (e.g. "Conversation", "Settings"). */
  name: string;
  /** When this changes after an error, the boundary resets automatically. */
  resetKey?: string | number | null;
  /** Compact inline layout for embedded cards such as MCP apps. */
  compact?: boolean;
  onRetry?: () => void;
  onError?: (error: Error, info: React.ErrorInfo) => void;
  children: React.ReactNode;
};

type PaneErrorBoundaryState = {
  hasError: boolean;
  error: unknown;
};

/**
 * Isolates rendering errors to a single pane or embedded surface so one bad
 * transcript, MCP app, or workspace tab never takes down the entire window.
 */
export class PaneErrorBoundary extends React.Component<PaneErrorBoundaryProps, PaneErrorBoundaryState> {
  state: PaneErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  static getDerivedStateFromError(error: unknown): PaneErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[PaneErrorBoundary:${this.props.name}]`, error, info.componentStack);
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: PaneErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
    this.props.onRetry?.();
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <PaneErrorFallback
          name={this.props.name}
          error={this.state.error}
          compact={this.props.compact}
          onRetry={this.handleRetry}
        />
      );
    }
    return this.props.children;
  }
}

export default PaneErrorBoundary;

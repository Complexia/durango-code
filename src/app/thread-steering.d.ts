export type ThreadSteeringCoordinator = {
  cancel: (threadIds: Iterable<string>) => void;
  enqueue: <T>(threadId: string, work: (cancelled: () => boolean) => Promise<T> | T) => Promise<T>;
};

export declare const createThreadSteeringCoordinator: () => ThreadSteeringCoordinator;

export type SteerTurnClassification =
  | { status: 'steered' }
  | { status: 'unconfirmed' }
  | { status: 'validation_error'; error: string }
  | { status: 'unsteered' };

export declare const classifySteerTurnResult: (result: unknown) => SteerTurnClassification;

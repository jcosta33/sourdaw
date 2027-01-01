import { createStore } from '#/infra/store/createStore';

export type AutoSaveFailureReason = 'quota' | 'storage';

export type AutoSaveHealthState =
    | { status: 'healthy' }
    | {
          status: 'failing';
          consecutiveFailures: number;
          failingSinceMs: number;
          reason: AutoSaveFailureReason;
          errorMessage: string;
      };

export const autoSaveHealthStore = createStore<AutoSaveHealthState>({
    initialData: { status: 'healthy' },
});

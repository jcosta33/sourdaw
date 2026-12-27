type ActiveRun = { progress: number; isCurrent: () => boolean };

/** Runtime bookkeeping for pitch analysis; reset invalidates all prior callbacks. */
export const analysisLifecycle = {
    nextRunId: 0,
    latestStartedRunId: 0,
    latestStartedRunProgress: 0,
    activeProgress: new Map<number, ActiveRun>(),
    latestByClip: new Map<string, number>(),
    epoch: 0,
    invalidate(): void {
        this.epoch += 1;
        this.activeProgress.clear();
        this.latestByClip.clear();
        this.latestStartedRunId = 0;
        this.latestStartedRunProgress = 0;
    },
};

import type { projectTrackToLiveStrip } from './projectTrackToLiveStrip';

type RuntimeTrackStripInitializationResult = Exclude<ReturnType<typeof projectTrackToLiveStrip>, undefined>;
type RuntimeTrackStripInitializationFailure = Exclude<
    RuntimeTrackStripInitializationResult,
    Readonly<{ acceptance: 'accepted'; application: 'applied' }>
>;

export class RuntimeTrackStripInitializationPostCommitError extends Error {
    public readonly outcome: RuntimeTrackStripInitializationFailure;
    public readonly pendingEffect: Readonly<{
        kind: 'runtime-graph';
        reason: string;
        remediation: 'retry' | 'repair';
        state: 'pending';
    }>;
    public readonly remediation: 'retry' | 'repair';

    constructor(outcome: RuntimeTrackStripInitializationFailure) {
        const remediation = outcome.acceptance === 'rejected' ? 'retry' : 'repair';
        super(
            outcome.acceptance === 'rejected'
                ? `Track strip initialization was rejected after project commit and requires ${remediation}: ${outcome.reason}`
                : `Track strip initialization requires ${remediation} after project commit: ${outcome.reason}`
        );
        this.name = 'RuntimeTrackStripInitializationPostCommitError';
        this.outcome = outcome;
        this.remediation = remediation;
        this.pendingEffect = Object.freeze({
            kind: 'runtime-graph',
            reason: outcome.reason,
            remediation,
            state: 'pending',
        });
    }
}

export function getRuntimeTrackStripInitializationPostCommitFailure(
    result: ReturnType<typeof projectTrackToLiveStrip>,
    trackId: string
): RuntimeTrackStripInitializationPostCommitError | undefined {
    if (result?.acceptance === 'accepted' && result.application === 'applied') {
        return undefined;
    }
    return new RuntimeTrackStripInitializationPostCommitError(
        result ?? {
            acceptance: 'rejected',
            application: 'not-applied',
            reason: `Track strip initialization did not produce a runtime outcome for ${trackId}`,
        }
    );
}

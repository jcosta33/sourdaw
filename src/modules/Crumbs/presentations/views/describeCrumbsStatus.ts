import type { CrumbsRecordingPhase } from '../../stores/crumbsRecordingStore';
import type { CrumbsStatus } from '../components/CrumbsScreenStatus';

const PHASE_WORDS: Record<CrumbsRecordingPhase, string> = {
    idle: 'Ready',
    preparing: 'Preparing...',
    waiting: 'Waiting...',
    recording: 'Recording...',
    finishing: 'Finishing...',
    completed: 'Completed',
    cancelled: 'Cancelled',
    failed: 'Failed',
};

const ACTIVE_PHASES: ReadonlySet<CrumbsRecordingPhase> = new Set(['preparing', 'waiting', 'recording', 'finishing']);

export function isCrumbsRecorderActive(phase: CrumbsRecordingPhase): boolean {
    return ACTIVE_PHASES.has(phase);
}

type CrumbsStatusWitnesses = {
    engineReady: boolean | null;
    isLoading: boolean;
    /** `idle` wherever no recorder is shown. */
    recorderPhase: CrumbsRecordingPhase;
};

/** The one word the screen shows: a take in progress first, then the engine, then how the last take ended. */
export function describeCrumbsStatus({ engineReady, isLoading, recorderPhase }: CrumbsStatusWitnesses): CrumbsStatus {
    if (recorderPhase === 'recording') {
        return { label: PHASE_WORDS.recording, tone: 'record' };
    }
    if (isCrumbsRecorderActive(recorderPhase)) {
        return { label: PHASE_WORDS[recorderPhase], tone: 'plain' };
    }
    if (engineReady === false) {
        return { label: 'Engine unavailable', tone: 'danger' };
    }
    if (engineReady === null || isLoading) {
        return { label: 'Loading...', tone: 'plain' };
    }
    return { label: PHASE_WORDS[recorderPhase], tone: 'plain' };
}

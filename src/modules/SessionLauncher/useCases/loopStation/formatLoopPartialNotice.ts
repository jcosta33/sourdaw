import type { startLoopStationCapture } from '#/modules/AudioEngine/useCases';

type PartialReason = Extract<
    Awaited<ReturnType<typeof startLoopStationCapture>['terminal']>,
    { kind: 'partial' }
>['reason'];

type FormatLoopPartialNoticeInput = {
    reason: PartialReason;
    durationSeconds: number;
    mode: 'loop-first-pass' | 'loop-overdub';
    storageOutcome: 'saved' | 'preserved-temp';
};

const LOOP_PARTIAL_REASON_MESSAGES: Record<PartialReason, string> = {
    'storage-write-failed': 'storage ran out of space or could not be written',
    'ring-overrun': 'the computer fell behind',
    'worker-crash': 'the recording worker stopped unexpectedly',
    'flush-timeout': 'the recorder timed out while finishing',
    'worker-error': 'the recorder encountered an error',
};

function formatDuration(durationSeconds: number): string {
    const safeSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
    const mins = Math.floor(safeSeconds / 60);
    const secs = Math.floor(safeSeconds % 60);
    if (mins > 0) {
        return `${String(mins)}:${String(secs).padStart(2, '0')}`;
    }
    const tenths = Math.floor((safeSeconds * 10) % 10);
    return `${String(secs)}.${String(tenths)}s`;
}

/** Format a Loop Station notice naming when and why recording stopped and whether the partial audio was kept. */
export function formatLoopPartialNotice({
    reason,
    durationSeconds,
    mode,
    storageOutcome,
}: FormatLoopPartialNoticeInput): string {
    const whenText = `after ${formatDuration(durationSeconds)} of audio`;
    const reasonText = LOOP_PARTIAL_REASON_MESSAGES[reason];
    if (mode === 'loop-first-pass') {
        if (storageOutcome === 'saved') {
            return `Loop recording stopped ${whenText} because ${reasonText}. The audio recorded up to that point was kept.`;
        }
        return `Loop recording stopped ${whenText} because ${reasonText}. Project storage could not save it, so the temporary recording was kept for recovery from the project bar.`;
    }
    if (storageOutcome === 'saved') {
        return `Loop overdub stopped ${whenText} because ${reasonText}. The audio recorded up to that point was mixed and kept.`;
    }
    return `Loop overdub stopped ${whenText} because ${reasonText}. The existing loop is still available, and the temporary overdub recording was kept for recovery from the project bar.`;
}

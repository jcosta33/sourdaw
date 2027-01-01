import { getTransportState } from '../../repositories/transport/getTransportState';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { formatMusicalPosition } from '../transportQueries/formatMusicalPosition';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

type PartialReason = Extract<Parameters<Parameters<typeof startAudioRecording>[1]>[0], { kind: 'partial' }>['reason'];

type FormatPartialRecordingNoticeInput = {
    reason: PartialReason;
    endBeat: number | null;
    durationSeconds: number;
    mode: 'manual' | 'punch';
    storageOutcome: 'saved' | 'preserved-temp';
};

const PARTIAL_REASON_MESSAGES: Record<PartialReason, string> = {
    'storage-write-failed': 'storage ran out of space or could not be written',
    'ring-overrun': 'the computer fell behind',
    'worker-crash': 'the recording worker stopped unexpectedly',
    'flush-timeout': 'the recorder timed out while finishing',
    'worker-error': 'the recorder encountered an error',
};

function formatStoppedDuration(durationSeconds: number): string {
    const safeSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
    const mins = Math.floor(safeSeconds / 60);
    const secs = Math.floor(safeSeconds % 60);
    if (mins > 0) {
        return `${String(mins)}:${String(secs).padStart(2, '0')}`;
    }
    const tenths = Math.floor((safeSeconds * 10) % 10);
    return `${String(secs)}.${String(tenths)}s`;
}

function formatStopWhen(endBeat: number | null, durationSeconds: number): string {
    if (endBeat !== null && Number.isFinite(endBeat) && endBeat >= 0) {
        const transport = getTransportState();
        const position = formatMusicalPosition({
            beat: endBeat,
            changes: timeSignatureMapStore.value?.changes ?? [],
            defaultNumerator: transport?.timeSignatureNumerator ?? 4,
            defaultDenominator: transport?.timeSignatureDenominator ?? 4,
        });
        return `at ${position}`;
    }
    return `after ${formatStoppedDuration(durationSeconds)} of audio`;
}

/** Format a musician-facing notice naming when and why recording stopped and how its audio was kept. */
export function formatPartialRecordingNotice({
    reason,
    endBeat,
    durationSeconds,
    mode,
    storageOutcome,
}: FormatPartialRecordingNoticeInput): string {
    const prefix = mode === 'punch' ? 'Punch-in recording' : 'Recording';
    const whenText = formatStopWhen(endBeat, durationSeconds);
    const reasonText = PARTIAL_REASON_MESSAGES[reason];
    if (storageOutcome === 'saved') {
        return `${prefix} stopped ${whenText} because ${reasonText}. The audio recorded up to that point was kept.`;
    }
    return `${prefix} stopped ${whenText} because ${reasonText}. Project storage could not save it, so the temporary recording was kept for recovery from the project bar.`;
}

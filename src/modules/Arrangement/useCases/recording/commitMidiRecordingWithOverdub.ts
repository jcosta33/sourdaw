import { logger } from '#/infra/logger/appLogger';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { captureRecordedControllerRetirement, takePendingOverdubPass } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip } from '../../stores/trackStore';

import { discardRecording } from './discardRecording';
import { RecordingRootMovedRefusal, recordingCommitGroups } from './recordingCommitGroup';
import { recordingPassTiming } from './recordingPassTiming';

type Outcome = 'refused' | 'closed';

function handleBatchFailure(
    error: unknown,
    entries: readonly { clip: Clip; retireControllers: () => void }[],
    stillOwnsCaptureRoot: () => boolean
): Outcome {
    if (error instanceof RecordingRootMovedRefusal) {
        notifyUser(
            'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
            'warning'
        );
        return 'refused';
    }
    logger.error(new Error('MIDI recording commit failed', { cause: error }));
    if (stillOwnsCaptureRoot()) {
        notifyUser('Recording failed — the take was discarded. Try recording again.', 'error');
        for (const entry of entries) {
            discardRecording(entry.clip.id);
            entry.retireControllers();
        }
    } else {
        notifyUser(
            'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
            'warning'
        );
    }
    return 'closed';
}

type ClipEntry = {
    clip: Clip;
    passOwner: ReturnType<typeof recordingPassTiming.ownedTakes>;
    retireControllers: () => void;
};

function isCommittedStatus(status: string): boolean {
    return status === 'committed' || status === 'committed-with-warning' || status === 'ambiguous';
}

function settleCommittedBatch(entries: readonly ClipEntry[], stillOwnsCaptureRoot: () => boolean): Outcome {
    for (const entry of entries) {
        recordingPassTiming.retireIfOwner(entry.clip.id, entry.passOwner);
    }
    const raw = getCrdtDoc<{ tracks: { tracks: { clips: { id: string }[] }[] } }>('root');
    let missing = 0;
    for (const entry of entries) {
        const exists = raw?.tracks.tracks.some((track) => track.clips.some((row) => row.id === entry.clip.id));
        if (stillOwnsCaptureRoot() && !exists) {
            entry.retireControllers();
            missing++;
        }
    }
    return missing === entries.length ? 'refused' : 'closed';
}

function batchLabel(clips: readonly Clip[]): string {
    const firstClip = clips[0];
    if (clips.length === 1 && firstClip) {
        return `Record clip "${firstClip.name}"`;
    }
    return 'Record tracks';
}

async function runCombinedBatch(input: {
    clips: readonly Clip[];
    entries: readonly ClipEntry[];
    overdubPass: NonNullable<ReturnType<typeof takePendingOverdubPass>>;
    overdubAction: Parameters<Parameters<NonNullable<ReturnType<typeof takePendingOverdubPass>>['runInOrder']>[0]>[0];
    stillOwnsCaptureRoot: () => boolean;
    commitClipsAlone: () => Promise<Outcome>;
}): Promise<Outcome> {
    if (!input.stillOwnsCaptureRoot()) {
        throw new RecordingRootMovedRefusal();
    }
    if (!input.overdubAction) {
        return input.commitClipsAlone();
    }
    const result = await executeAppActionBatch(
        [...input.clips.map((clip) => ({ type: 'commitRecording' as const, payload: { clip } })), input.overdubAction],
        {
            groupId: `recording-${crypto.randomUUID()}`,
            groupLabel: batchLabel(input.clips),
            shouldExecute: () => {
                if (!input.stillOwnsCaptureRoot()) {
                    throw new RecordingRootMovedRefusal();
                }
                return true;
            },
        }
    );
    if (isCommittedStatus(result.status)) {
        return settleCommittedBatch(input.entries, input.stillOwnsCaptureRoot);
    }
    if (!input.stillOwnsCaptureRoot()) {
        throw new RecordingRootMovedRefusal();
    }
    const fallbackOutcome = await input.commitClipsAlone();
    if (input.stillOwnsCaptureRoot()) {
        input.overdubPass.reportFailure(new Error('reason' in result ? result.reason : result.status));
    }
    return fallbackOutcome;
}

export async function commitMidiRecordingWithOverdub(input: {
    clips: readonly Clip[];
    stillOwnsCaptureRoot: () => boolean;
    commitClip: (clip: Clip) => Promise<Outcome>;
}): Promise<Outcome> {
    if (input.clips.length === 0) {
        return 'closed';
    }
    const clipIds = input.clips.map((clip) => clip.id);
    const overdubPass = takePendingOverdubPass(clipIds);
    if (!overdubPass || recordingCommitGroups.attachOverdubPass(clipIds, overdubPass)) {
        const outcomes = await Promise.all(input.clips.map((clip) => input.commitClip(clip)));
        return outcomes.every((outcome) => outcome === 'refused') ? 'refused' : 'closed';
    }
    const entries: ClipEntry[] = input.clips.map((clip) => ({
        clip,
        passOwner: recordingPassTiming.ownedTakes(clip.id),
        retireControllers: captureRecordedControllerRetirement(clip.id),
    }));
    async function commitClipsAlone(): Promise<Outcome> {
        const outcomes = await Promise.all(input.clips.map((clip) => input.commitClip(clip)));
        return outcomes.length > 0 && outcomes.every((outcome) => outcome === 'refused') ? 'refused' : 'closed';
    }

    try {
        return await overdubPass.runInOrder(
            (overdubAction) =>
                runCombinedBatch({
                    clips: input.clips,
                    entries,
                    overdubPass,
                    overdubAction,
                    stillOwnsCaptureRoot: input.stillOwnsCaptureRoot,
                    commitClipsAlone,
                }),
            input.stillOwnsCaptureRoot
        );
    } catch (error: unknown) {
        return handleBatchFailure(error, entries, input.stillOwnsCaptureRoot);
    }
}

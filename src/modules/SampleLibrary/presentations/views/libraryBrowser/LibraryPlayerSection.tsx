import { type ReactElement, useState } from 'react';

import { type SampleRecord } from '../../../models/LibraryTypes';
import { sampleKeyLabel } from '../../../models/SampleKeyLabel';
import { describeSampleFit, describeSyncResult } from '../../../models/SamplePlayerText';
import { readKeyRelation } from '../../../models/SampleSongFit';
import { CUE_UNAVAILABLE_REASONS } from '../../components/AuditionOutputControl';
import { LibrarySamplePlayer } from '../../components/LibrarySamplePlayer';
import { describeSourceBpmProblem } from '../../components/sourceBpmStatus';
import { type LibraryPreview } from '../libraryPreviewTypes';

import { type LibraryBrowserPreviewController, type PlayRefusal } from './useLibraryBrowserPreview';
import { usePlayhead } from './usePlayhead';
import { useSampleOutline } from './useSampleOutline';
import { useHasOneTempo, useSongSetting } from './useSongFit';

/**
 * Says why a chosen Cue cannot be used when it stops being usable and again each time it refuses a play; the
 * words go when the player moves to another sample.
 */
function useCueNotice(
    { output, availability }: LibraryBrowserPreviewController['auditionOutput'],
    sampleId: string,
    refusal: PlayRefusal | null
): { words: string; turn: number } | undefined {
    const reason = output === 'cue' ? CUE_UNAVAILABLE_REASONS[availability] : undefined;
    const [notice, setNotice] = useState<{
        reason: string | undefined;
        sampleId: string | null;
        refusal: PlayRefusal | null;
        turn: number;
    }>({ reason: undefined, sampleId: null, refusal: null, turn: 0 });

    if (reason !== notice.reason) {
        setNotice({ ...notice, reason, sampleId, refusal });
    } else if (refusal !== notice.refusal) {
        setNotice({ reason, sampleId: refusal?.sampleId ?? null, refusal, turn: notice.turn + 1 });
    } else if (notice.sampleId !== null && notice.sampleId !== sampleId) {
        setNotice({ ...notice, sampleId: null });
    }
    if (notice.reason === undefined || notice.sampleId !== sampleId) {
        return undefined;
    }
    return { words: notice.reason, turn: notice.turn };
}

type LibraryPlayerSectionProps = {
    preview: LibraryPreview;
    previewController: LibraryBrowserPreviewController;
    sample: SampleRecord;
    /** Working in the player picks its sample, so nothing swaps it from under an open editor. */
    onPick: (sample: SampleRecord) => void;
};

export function LibraryPlayerSection({
    preview,
    previewController,
    sample,
    onPick,
}: LibraryPlayerSectionProps): ReactElement {
    const { songTempo, songKey } = useSongSetting();
    const hasOneTempo = useHasOneTempo();
    const seconds = usePlayhead(previewController.isAuditioning(sample.id) ? sample.id : null, preview.playheadSeconds);
    const cueNotice = useCueNotice(previewController.auditionOutput, sample.id, previewController.playRefusal);
    const outline = useSampleOutline(sample.id, preview.auditioned);

    const sourceBpm = previewController.readSourceBpm(sample);
    const sourceBpmDraft = previewController.sourceBpmDraft(sample);
    let syncResult: string | undefined;
    if (sourceBpm !== undefined) {
        // Sync launches at the tempo of the next bar, so with several tempos no one figure holds.
        syncResult = 'Follows the tempo map';
        if (hasOneTempo) {
            syncResult = describeSyncResult(sourceBpm, songTempo);
        }
    } else if (previewController.syncToProjectTempo) {
        syncResult = 'Needs a source BPM';
    }

    const handleSyncChange = (enabled: boolean): void => {
        previewController.handleStopPreview();
        previewController.setSyncToProjectTempo(enabled);
    };
    const storedKey = sample.analysis?.key;
    let keyLabel: ReturnType<typeof sampleKeyLabel> | undefined;
    if (storedKey !== undefined) {
        keyLabel = sampleKeyLabel(storedKey);
    }

    return (
        <LibrarySamplePlayer
            onFocus={() => onPick(sample)}
            screen={{
                sample: { id: sample.id, name: sample.displayName },
                outline,
                seconds,
                durationSec: outline?.durationSec ?? sample.format.durationSec,
                keyLabel,
                sourceBpm: sourceBpmDraft,
                onSourceBpmCommit: (draft) => previewController.writeSourceBpm(sample, draft),
            }}
            controls={{
                sync: previewController.syncToProjectTempo,
                syncResult,
                onSyncChange: handleSyncChange,
                output: previewController.auditionOutput,
                gain: preview.gain,
                onGainChange: preview.setGain,
            }}
            fit={describeSampleFit({ sourceBpm, songTempo, keyRelation: readKeyRelation(storedKey, songKey) })}
            sourceBpmProblem={describeSourceBpmProblem(
                previewController.sourceBpmStatus(sample),
                sourceBpmDraft,
                sourceBpm
            )}
            cueNotice={cueNotice}
        />
    );
}

import { type ReactElement, useState } from 'react';

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { type SampleRecord } from '../../../models/LibraryTypes';
import { sampleKeyLabel } from '../../../models/SampleKeyLabel';
import { describeSampleFit, describeSyncResult } from '../../../models/SamplePlayerText';
import { readKeyRelation } from '../../../models/SampleSongFit';
import { CUE_UNAVAILABLE_REASONS } from '../../components/AuditionOutputControl';
import { LibrarySamplePlayer } from '../../components/LibrarySamplePlayer';
import { sourceBpmMessage } from '../../components/sourceBpmStatus';
import { type LibraryPreview } from '../libraryPreviewTypes';

import { type LibraryBrowserPreviewController } from './useLibraryBrowserPreview';
import { usePlayhead } from './usePlayhead';
import { useSongSetting } from './useSongFit';

/** Says once why a chosen Cue stopped being usable; the words go when the player moves to another sample. */
function useCueNotice(
    { output, availability }: LibraryBrowserPreviewController['auditionOutput'],
    sampleId: string
): string | undefined {
    const reason = output === 'cue' ? CUE_UNAVAILABLE_REASONS[availability] : undefined;
    const [notice, setNotice] = useState<{ reason: string | undefined; sampleId: string | null }>({
        reason: undefined,
        sampleId: null,
    });

    if (reason !== notice.reason) {
        setNotice({ reason, sampleId });
    } else if (notice.sampleId !== null && notice.sampleId !== sampleId) {
        setNotice({ reason, sampleId: null });
    }
    return notice.sampleId === sampleId ? notice.reason : undefined;
}

type LibraryPlayerSectionProps = {
    preview: LibraryPreview;
    previewController: LibraryBrowserPreviewController;
    sample: SampleRecord;
};

export function LibraryPlayerSection({ preview, previewController, sample }: LibraryPlayerSectionProps): ReactElement {
    const { songTempo, songKey } = useSongSetting();
    const seconds = usePlayhead(previewController.isAuditioning(sample.id) ? sample.id : null, preview.playheadSeconds);
    const cueNotice = useCueNotice(previewController.auditionOutput, sample.id);

    const auditioned = preview.auditioned?.id === sample.id ? preview.auditioned.buffer : null;
    const buffer = getCachedAudioBuffer({ bufferId: sample.id }) ?? auditioned;

    const sourceBpm = previewController.readSourceBpm(sample);
    let syncResult: string | undefined;
    if (sourceBpm !== undefined) {
        syncResult = describeSyncResult(sourceBpm, songTempo);
    } else if (previewController.syncToProjectTempo) {
        syncResult = 'Needs a source BPM';
    }

    const handleSyncChange = (enabled: boolean): void => {
        previewController.handleStopPreview();
        previewController.setSyncToProjectTempo(enabled);
    };
    const storedKey = sample.analysis?.key;

    return (
        <LibrarySamplePlayer
            screen={{
                sample: { id: sample.id, name: sample.displayName },
                buffer,
                seconds,
                durationSec: buffer?.duration ?? sample.format.durationSec,
                keyLabel: storedKey === undefined ? undefined : sampleKeyLabel(storedKey),
                sourceBpm: previewController.sourceBpmDraft(sample),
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
            sourceBpmProblem={sourceBpmMessage(previewController.sourceBpmStatus(sample))}
            cueNotice={cueNotice}
        />
    );
}

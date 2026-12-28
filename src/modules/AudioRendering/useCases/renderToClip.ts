import { type RetiredTakeLaneSnapshot } from '#/modules/Arrangement/events';
import {
    addClip,
    addTrack,
    captureRetiredTakeLanes,
    getTrackStoreState,
    projectTrackToLiveStrip,
    removeClip,
    removeTrack,
    resolveBouncedClipEndBeat,
    restoreTakesForClip,
    restoreTrackAtIndex,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import { pushUndoEntry, REDO_NOT_APPLIED } from '#/modules/Command/useCases';
import { readBeatAtSamples, readSecondsAtBeat } from '#/modules/Transport/stores';

export type RenderToClipInput = {
    /** Target track id, or the literal 'new' to create a fresh audio track. */
    targetTrackId: string;
    startBeat: number;
    /** Musical end of the rendered selection, before any tail. */
    endBeat: number;
    /** Seconds of tail the render carried past the selection; 0 when it rendered none. */
    tailSeconds: number;
    buffer: AudioBuffer;
    name: string;
    /** Re-checked after rendered PCM lands in storage so a cancelled export never places its clip. */
    shouldCommit?: () => boolean;
};

export type RenderToClipOutput = {
    trackId: string;
    clipId: string;
    audioBufferId: string;
};

// A capped render may end before the selection even when a tail was requested.
// Compare in frames: a complete render rounds its requested frame count up,
// whereas even a one-frame shortfall means its returned audio ends first.
// A complete render with a tail spans the buffer; without one it ends on the grid.
function resolveClipEndBeat(input: RenderToClipInput): number {
    const sampleRate = input.buffer.sampleRate;
    const startSamples = Math.round(readSecondsAtBeat({ beat: input.startBeat }) * sampleRate);
    const requestedEndSamples = Math.round(readSecondsAtBeat({ beat: input.endBeat }) * sampleRate);
    const renderedEndSamples = startSamples + input.buffer.length;
    if (renderedEndSamples < requestedEndSamples) {
        return readBeatAtSamples({ samples: renderedEndSamples, sampleRate });
    }

    if (input.tailSeconds <= 0) {
        return input.endBeat;
    }
    return resolveBouncedClipEndBeat({
        startBeat: input.startBeat,
        musicalEndBeat: input.endBeat,
        renderedBuffer: input.buffer,
        timelineSecondsAtBeat: (beat) => readSecondsAtBeat({ beat }),
        projectSampleToBeat: readBeatAtSamples,
    });
}

type CreatedTrackCapture = {
    trackJson: string;
    trackIndex: number;
    wasSelected: boolean;
};

// The track as the undo found it, devices added since the render included: the redo puts this row back
// rather than a bare one. The clip is already out of the row, because the redo re-creates it by id.
function captureCreatedTrack(trackId: string): CreatedTrackCapture | null {
    const state = getTrackStoreState();
    const trackIndex = state?.tracks.findIndex((track) => track.id === trackId) ?? -1;
    const track = state?.tracks[trackIndex];
    if (!state || !track) {
        return null;
    }
    return { trackJson: JSON.stringify(track), trackIndex, wasSelected: state.selectedTrackId === trackId };
}

// Puts the row back without touching the engine: the plugins activate only once the whole redo has applied.
// False when there is nothing to put back: the track was already gone when the undo ran, or its id or
// slot has been taken since.
function restoreCreatedTrack(trackId: string, capture: CreatedTrackCapture | null): boolean {
    if (!capture || !restoreTrackAtIndex({ trackJson: capture.trackJson, trackIndex: capture.trackIndex })) {
        return false;
    }
    const state = getTrackStoreState();
    if (state && capture.wasSelected && state.selectedTrackId === null) {
        setTrackStoreState({ ...state, selectedTrackId: trackId });
    }
    return true;
}

// One failed barrier does not certify a write, and a transient IDB abort or witness
// change is retried on a fresh barrier (audioBufferCache retries failed sources).
const RENDER_PCM_DURABILITY_ATTEMPTS = 3;

async function ensureRenderedBufferDurable(bufferId: string): Promise<boolean> {
    for (let attempt = 0; attempt < RENDER_PCM_DURABILITY_ATTEMPTS; attempt += 1) {
        const receipt = await ensureCachedAudioBuffersDurable([bufferId]);
        if (receipt.status !== 'durable') {
            continue;
        }
        try {
            if (receipt.isCurrent()) {
                return true;
            }
        } finally {
            receipt.release();
        }
    }
    return false;
}

/**
 * A completed inline render makes its PCM durable in IndexedDB before its clip enters
 * the arrangement: autosave serializes the clip immediately and fails required-audio
 * preflight if the fire-and-forget cache write has not landed.
 */
export async function renderToClip(input: RenderToClipInput): Promise<RenderToClipOutput | null> {
    const audioBufferId = `rendered-${crypto.randomUUID()}`;
    cacheAudioBuffer({ buffer: input.buffer, bufferId: audioBufferId });
    if (!(await ensureRenderedBufferDurable(audioBufferId)) || input.shouldCommit?.() === false) {
        return null;
    }

    const createdNewTrack = input.targetTrackId === 'new';
    let trackId: string;
    if (createdNewTrack) {
        const created = addTrack({ name: input.name, kind: 'audio' });
        if (!created) {
            return null;
        }
        trackId = created.id;
    } else {
        trackId = input.targetTrackId;
    }

    const endBeat = resolveClipEndBeat(input);

    const clip = addClip({
        trackId,
        startBeat: input.startBeat,
        endBeat,
        name: input.name,
        type: 'audio',
        audioBufferId,
    });

    if (!clip) {
        if (createdNewTrack) {
            removeTrack(trackId);
        }
        return null;
    }

    // Redo re-creates the clip under the id it was rendered with, so the takes the
    // undo retires come back under the same clip identity. Only the undo knows what
    // the clip is carrying by the time it leaves, so it takes the capture.
    let retiredTakeLanes: readonly RetiredTakeLaneSnapshot[] = [];
    let createdTrackCapture: CreatedTrackCapture | null = null;

    pushUndoEntry(
        'Render to clip',
        () => {
            retiredTakeLanes = captureRetiredTakeLanes([clip.id]);
            removeClip(clip.id);
            if (createdNewTrack) {
                createdTrackCapture = captureCreatedTrack(trackId);
                removeTrack(trackId);
            }
        },
        () => {
            if (createdNewTrack && !restoreCreatedTrack(trackId, createdTrackCapture)) {
                return REDO_NOT_APPLIED;
            }
            const recreated = addClip({
                id: clip.id,
                trackId,
                startBeat: input.startBeat,
                endBeat,
                name: input.name,
                type: 'audio',
                audioBufferId,
            });
            if (!recreated) {
                // The target track is gone, or the id is taken: nothing came back, so
                // putting the capture back would insert a lane for a track and a clip
                // that exist nowhere. The redo reports that it did not apply instead, and a
                // track it just put back goes again, so no half of the render stays behind.
                if (createdNewTrack) {
                    removeTrack(trackId);
                }
                return REDO_NOT_APPLIED;
            }
            restoreTakesForClip(retiredTakeLanes);
            if (createdNewTrack) {
                projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
            }
            return undefined;
        },
        // The redo closure re-creates the rendered clip with this buffer id.
        { restoresBufferIds: [audioBufferId] }
    );

    return { trackId, clipId: clip.id, audioBufferId };
}

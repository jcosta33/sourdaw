import { continuesLoopingMidiPhase, loopingMidiLengthEntry, midiFragmentWindowEntry } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { applySlicedClipFades } from '../clipEditing/applySlicedClipFades';
import { audioSourceAtBeat } from '../clipEditing/audioSourceAtBeat';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';

export type SelectionBounceSplitOp = {
    sourceClipId: string;
    newClipId: string;
    splitBeat: number;
    discardBeforeBeat?: number;
    copiesLoopMaterial: boolean;
};

export type PartitionedSelectionClips = {
    keptClips: Clip[];
    keptRightClipIds: string[];
    removedMidiClipIds: string[];
    removedTakeClipIds: string[];
    reKeyTargets: Map<string, string>;
    sourceMidiClipIds: string[];
    generatedMidiClipIds: string[];
    splitOps: SelectionBounceSplitOp[];
};

/** A shortened left fragment must not redefine an implicit original repeat period. */
function bouncedLeftContentEntry(clip: Clip) {
    if (clip.type === 'midi') {
        return loopingMidiLengthEntry(clip);
    }
    if (!clip.loopEnabled || clip.loopLength !== undefined) {
        return {};
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        loopEnabled: true,
    });
    return { loopLength: loopLengthBeats };
}

/** A right audio fragment keeps its physical entry and the original pass/reset grid. */
function bouncedRightContentEntry(clip: Clip, endBeat: number, timeline: TempoTimeline) {
    if (clip.type === 'midi') {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    const source = audioSourceAtBeat(clip, endBeat, timeline);
    return source ? { ...source, midiOffsetBeats: 0 } : null;
}

type RightSourceEntry = NonNullable<ReturnType<typeof bouncedRightContentEntry>>;

function buildLeftFragment(clip: Clip, startBeat: number, timeline: TempoTimeline, name?: string): Clip {
    return stripCutEdgeMicroFades(
        applySlicedClipFades(
            {
                ...clip,
                endBeat: startBeat,
                ...(name === undefined ? {} : { name }),
                ...bouncedLeftContentEntry(clip),
            },
            clip,
            { startBeat: clip.startBeat, endBeat: startBeat },
            timeline
        ),
        { start: false, end: true }
    );
}

function buildRightFragment(
    clip: Clip,
    rightClipId: string,
    endBeat: number,
    rightSource: RightSourceEntry,
    timeline: TempoTimeline,
    name?: string
): Clip {
    return stripCutEdgeMicroFades(
        applySlicedClipFades(
            {
                ...clip,
                id: rightClipId,
                startBeat: endBeat,
                ...(name === undefined ? {} : { name }),
                audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (endBeat - clip.startBeat),
                ...rightSource,
            },
            clip,
            { startBeat: endBeat, endBeat: clip.endBeat },
            timeline
        ),
        { start: true, end: false }
    );
}

function partitionSpanningClip(
    out: PartitionedSelectionClips,
    clip: Clip,
    startBeat: number,
    endBeat: number,
    rightSource: RightSourceEntry,
    timeline: TempoTimeline
): void {
    const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
    out.keptRightClipIds.push(rightClipId);
    out.reKeyTargets.set(clip.id, rightClipId);
    out.keptClips.push(
        buildLeftFragment(clip, startBeat, timeline, `${clip.name} (L)`),
        buildRightFragment(clip, rightClipId, endBeat, rightSource, timeline, `${clip.name} (R)`)
    );
    if (clip.type === 'midi') {
        out.generatedMidiClipIds.push(rightClipId);
        out.splitOps.push({
            sourceClipId: clip.id,
            newClipId: rightClipId,
            splitBeat: endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
            discardBeforeBeat: startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
            copiesLoopMaterial: continuesLoopingMidiPhase(clip),
        });
    }
}

function partitionLeftEdgeClip(
    out: PartitionedSelectionClips,
    clip: Clip,
    startBeat: number,
    timeline: TempoTimeline
): void {
    out.keptClips.push(buildLeftFragment(clip, startBeat, timeline));
    if (clip.type === 'midi') {
        const mediaSplit = startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
        const discardId = `clip-bsel-discard-${crypto.randomUUID().slice(0, 8)}`;
        out.generatedMidiClipIds.push(discardId);
        out.splitOps.push({
            sourceClipId: clip.id,
            newClipId: discardId,
            splitBeat: mediaSplit,
            discardBeforeBeat: mediaSplit,
            copiesLoopMaterial: continuesLoopingMidiPhase(clip),
        });
        out.removedMidiClipIds.push(discardId);
    }
}

function partitionRightEdgeClip(
    out: PartitionedSelectionClips,
    clip: Clip,
    endBeat: number,
    rightSource: RightSourceEntry,
    timeline: TempoTimeline
): void {
    const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
    out.keptRightClipIds.push(rightClipId);
    out.reKeyTargets.set(clip.id, rightClipId);
    out.keptClips.push(buildRightFragment(clip, rightClipId, endBeat, rightSource, timeline));
    if (clip.type === 'midi') {
        out.generatedMidiClipIds.push(rightClipId);
        const mediaSplit = endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
        out.splitOps.push({
            sourceClipId: clip.id,
            newClipId: rightClipId,
            splitBeat: mediaSplit,
            discardBeforeBeat: mediaSplit,
            copiesLoopMaterial: continuesLoopingMidiPhase(clip),
        });
        out.removedMidiClipIds.push(clip.id);
    }
}

/**
 * Partial overlaps are split at the selection edges so out-of-range material
 * survives (ledger M-031) — same split convention as deleteTimeRange (#608).
 * Fully-inside clips are removed with their MIDI data and takes cleaned;
 * spanning and right-edge survivors are re-keyed onto their fresh right id.
 */
export function partitionSelectionBounceClips(
    clips: readonly Clip[],
    startBeat: number,
    endBeat: number,
    timeline: TempoTimeline
): PartitionedSelectionClips | null {
    const out: PartitionedSelectionClips = {
        keptClips: [],
        keptRightClipIds: [],
        removedMidiClipIds: [],
        removedTakeClipIds: [],
        reKeyTargets: new Map(),
        sourceMidiClipIds: [],
        generatedMidiClipIds: [],
        splitOps: [],
    };

    for (const clip of clips) {
        if (clip.endBeat <= startBeat || clip.startBeat >= endBeat) {
            out.keptClips.push(clip);
            continue;
        }
        if (clip.type === 'midi') {
            out.sourceMidiClipIds.push(clip.id);
        }
        if (clip.startBeat >= startBeat && clip.endBeat <= endBeat) {
            out.removedMidiClipIds.push(clip.id);
            out.removedTakeClipIds.push(clip.id);
            continue;
        }
        const rightSource = clip.endBeat > endBeat ? bouncedRightContentEntry(clip, endBeat, timeline) : null;
        if (clip.endBeat > endBeat && rightSource === null) {
            return null;
        }
        if (clip.startBeat < startBeat && clip.endBeat > endBeat) {
            partitionSpanningClip(out, clip, startBeat, endBeat, rightSource!, timeline);
            continue;
        }
        if (clip.startBeat < startBeat) {
            partitionLeftEdgeClip(out, clip, startBeat, timeline);
            continue;
        }
        partitionRightEdgeClip(out, clip, endBeat, rightSource!, timeline);
    }

    return out;
}

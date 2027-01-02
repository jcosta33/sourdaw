import { type RefObject, useLayoutEffect } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { takeLaneStore, trackStore, type Clip, type TrackStoreState } from '#/modules/Arrangement/stores';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import { resolveClipBeatOrigin, resolveClipSongGridOrigin } from '#/utils/clipLoopOrigin';

import { type MidiNote } from '../../../../models/MidiNoteViewTypes';
import { getMpeExpressionLanesForDeviceTypes } from '../../../helpers/mpeAvailability';
import { areOpenedClipNotesEqual } from '../../../helpers/openedClipNotesEquality';
import { EMPTY_NOTES, getPianoRollExtentBeats } from '../../../helpers/pianoRollConstants';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;
type TakeLaneState = Parameters<typeof projectPianoRollTakeNotes>[2];

/**
 * Structural equality for the `clipId -> length in beats` map used to derive
 * the grid extent. The selector below rebuilds this record on every
 * `trackStore` notification (its identity is never stable), so
 * `useStoreSelector` needs a predicate to tell a real length change from the
 * same lengths in a new wrapper — otherwise every store notification would
 * recompute `extentBeats` and re-run the layout effects that report it
 * upward.
 */
function areClipLengthsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
    if (a === b) {
        return true;
    }
    const ids = Object.keys(a);
    if (ids.length !== Object.keys(b).length) {
        return false;
    }
    return ids.every((id) => a[id] === b[id]);
}

/** Structural equality for the edited track's device-type list, so a `trackStore` notification that leaves the instrument unchanged cannot re-render the roll. */
function areDeviceTypesEqual(a: readonly string[], b: readonly string[]): boolean {
    if (a === b) {
        return true;
    }
    if (a.length !== b.length) {
        return false;
    }
    return a.every((type, index) => type === b[index]);
}

function selectOpenedClipNotes(
    state: MidiStoreState | null,
    clipId: string,
    openedClipIds: string[] | undefined
): Record<string, MidiNote[]> | undefined {
    if (!openedClipIds || openedClipIds.length === 0) {
        return undefined;
    }
    const entries: Array<[string, MidiNote[]]> = openedClipIds
        .filter((id) => id !== clipId)
        .map((id) => [id, state?.notesByClipId[id] ?? []]);
    return Object.fromEntries(entries);
}

function selectClipLengthsBeats(
    state: TrackStoreState | null,
    clipId: string,
    openedClipIds: string[] | undefined
): Record<string, number> {
    const ids = openedClipIds && openedClipIds.length > 0 ? [clipId, ...openedClipIds] : [clipId];
    const lengths: Record<string, number> = {};
    for (const id of ids) {
        let length = 0;
        for (const track of state?.tracks ?? []) {
            const clip = track.clips.find((candidate) => candidate.id === id);
            if (clip) {
                length = clip.endBeat - clip.startBeat;
                break;
            }
        }
        lengths[id] = length;
    }
    return lengths;
}

function selectTrackDeviceTypes(state: TrackStoreState | null, trackId: string): string[] {
    return state?.tracks.find((candidate) => candidate.id === trackId)?.devices.map((device) => device.type) ?? [];
}

function buildEditedClips(trackState: TrackStoreState | null, ids: ReadonlySet<string>): Map<string, Clip> {
    const editedClips = new Map<string, Clip>();
    for (const track of trackState?.tracks ?? []) {
        for (const clip of track.clips) {
            if (ids.has(clip.id)) {
                editedClips.set(clip.id, clip);
            }
        }
    }
    return editedClips;
}

type TakeProjectionInput = {
    editedClips: ReadonlyMap<string, Clip>;
    laneState: TakeLaneState;
    clipId: string;
    baseNotes: MidiNote[];
    baseOpenedClipNotes: Record<string, MidiNote[]> | undefined;
};

function buildTakeProjections(input: TakeProjectionInput): Map<string, PianoRollTakeNotes> {
    const takeProjections = new Map<string, PianoRollTakeNotes>();
    for (const [id, clip] of input.editedClips) {
        if (clip.type === 'midi') {
            takeProjections.set(
                id,
                projectPianoRollTakeNotes(
                    clip,
                    clip.trackId,
                    input.laneState,
                    id === input.clipId ? input.baseNotes : (input.baseOpenedClipNotes?.[id] ?? [])
                )
            );
        }
    }
    return takeProjections;
}

function visibleNotes(id: string, original: MidiNote[], takeProjections: ReadonlyMap<string, PianoRollTakeNotes>) {
    const projection = takeProjections.get(id);
    if (!projection) {
        return original;
    }
    return [...projection.baseNotes, ...projection.notes];
}

function buildOpenedClipNotes(
    baseOpenedClipNotes: Record<string, MidiNote[]> | undefined,
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes>
): Record<string, MidiNote[]> | undefined {
    if (!baseOpenedClipNotes) {
        return undefined;
    }
    const entries: Array<[string, MidiNote[]]> = Object.entries(baseOpenedClipNotes).map(([id, original]) => [
        id,
        visibleNotes(id, original, takeProjections),
    ]);
    return Object.fromEntries(entries);
}

type ContentWidthInput = {
    clipId: string;
    clipLengthsBeats: Record<string, number>;
    notes: MidiNote[];
    openedClipNotes: Record<string, MidiNote[]> | undefined;
    beatWidth: number;
    originBeat: number;
};

function computeContentWidth(input: ContentWidthInput): number {
    const { clipId, clipLengthsBeats, notes, openedClipNotes, beatWidth, originBeat } = input;
    const extentBeats = getPianoRollExtentBeats(
        [
            { clipLengthBeats: clipLengthsBeats[clipId] ?? 0, notes },
            ...Object.entries(openedClipNotes ?? {}).map(([id, openedNotes]) => ({
                clipLengthBeats: clipLengthsBeats[id] ?? 0,
                notes: openedNotes,
            })),
        ],
        originBeat
    );
    return extentBeats * beatWidth;
}

export type PianoRollEditorProjectionProps = {
    clipId: string;
    trackId: string;
    openedClipIds?: string[];
    onBeatWidthChange?: (beatWidth: number) => void;
    onContentWidthChange?: (contentWidth: number) => void;
};

export type PianoRollEditorProjectionInput = {
    props: PianoRollEditorProjectionProps;
    beatWidth: number;
    scrollRef: RefObject<HTMLDivElement | null>;
};

export type PianoRollEditorProjection = {
    baseNotes: MidiNote[];
    editedClips: Map<string, Clip>;
    takeProjections: Map<string, PianoRollTakeNotes>;
    notes: MidiNote[];
    openedClipNotes: Record<string, MidiNote[]> | undefined;
    contentWidth: number;
    originBeat: number;
    gridOriginBeat: number;
    mpeExpressionLanes: ReturnType<typeof getMpeExpressionLanesForDeviceTypes>;
};

type ReportViewportDimensionsInput = {
    scrollRef: RefObject<HTMLDivElement | null>;
    beatWidth: number;
    contentWidth: number;
    onBeatWidthChange?: (beatWidth: number) => void;
    onContentWidthChange?: (contentWidth: number) => void;
};

function useReportViewportDimensions({
    scrollRef,
    beatWidth,
    contentWidth,
    onBeatWidthChange,
    onContentWidthChange,
}: ReportViewportDimensionsInput): void {
    useLayoutEffect(() => {
        onBeatWidthChange?.(beatWidth);
    }, [beatWidth, onBeatWidthChange]);

    useLayoutEffect(() => {
        const viewport = scrollRef.current;
        if (!viewport) {
            return undefined;
        }
        const report = (): void => {
            onContentWidthChange?.(Math.max(viewport.clientWidth, contentWidth));
        };
        report();
        const ro = new ResizeObserver(report);
        ro.observe(viewport);
        return () => ro.disconnect();
    }, [onContentWidthChange, contentWidth, scrollRef]);
}

export function usePianoRollEditorProjection(input: PianoRollEditorProjectionInput): PianoRollEditorProjection {
    const { props, beatWidth, scrollRef } = input;
    const { onBeatWidthChange, onContentWidthChange } = props;
    const baseNotes = useStoreSelector(midiStore, (state: MidiStoreState | null) => {
        const source = props;
        return state?.notesByClipId[source.clipId] ?? EMPTY_NOTES;
    });
    const baseOpenedClipNotes = useStoreSelector(
        midiStore,
        (state: MidiStoreState | null) => {
            const source = props;
            return selectOpenedClipNotes(state, source.clipId, source.openedClipIds);
        },
        areOpenedClipNotesEqual
    );
    const laneState = useStore(takeLaneStore);
    const trackState = useStore(trackStore);
    const ids = new Set(props.openedClipIds ?? []);
    ids.add(props.clipId);
    const editedClips = buildEditedClips(trackState, ids);
    const primaryClip = editedClips.get(props.clipId);
    const originBeat = resolveClipBeatOrigin(primaryClip);
    const gridOriginBeat = resolveClipSongGridOrigin(primaryClip);
    const takeProjections = buildTakeProjections({
        editedClips,
        laneState,
        clipId: props.clipId,
        baseNotes,
        baseOpenedClipNotes,
    });
    const notes = visibleNotes(props.clipId, baseNotes, takeProjections);
    const openedClipNotes = buildOpenedClipNotes(baseOpenedClipNotes, takeProjections);
    // Length of the primary clip plus every clip opened alongside it, read from
    // the Arrangement module's own store (foreign modules may read another
    // module's store directly). Drives the grid extent below so the piano roll
    // spans everything actually drawn, not just the clip it was opened on. An
    // opened clip may live on any track, so this searches every track's clips
    // rather than only `trackId`'s.
    const clipLengthsBeats = useStoreSelector(
        trackStore,
        (state: TrackStoreState | null) => {
            const source = props;
            return selectClipLengthsBeats(state, source.clipId, source.openedClipIds);
        },
        areClipLengthsEqual
    );
    // Device types of the track being edited — the per-track truth the
    // expression-lane selector offers MPE lanes from: a lane appears only
    // when the track's own instrument sounds it.
    const trackDeviceTypes = useStoreSelector(
        trackStore,
        (state: TrackStoreState | null) => {
            const source = props;
            return selectTrackDeviceTypes(state, source.trackId);
        },
        areDeviceTypesEqual
    );
    // Extent is derived from the primary clip and every opened clip together —
    // see `getPianoRollExtentBeats`. Opened clips' notes are drawn in this same
    // coordinate space and are editable, not read-only, so their content must
    // also grow the extent.
    //
    // This is a CSS layout measurement and nothing else: it is the width of
    // the scroll wrapper below and of the expression lane's content. It is
    // deliberately unbounded and independent of `devicePixelRatio` — the
    // canvas backing store is sized from the viewport, not from this, so no
    // zoom level can put a beat outside it.
    const contentWidth = computeContentWidth({
        clipId: props.clipId,
        clipLengthsBeats,
        notes,
        openedClipNotes,
        beatWidth,
        originBeat,
    });

    useReportViewportDimensions({
        scrollRef,
        beatWidth,
        contentWidth,
        onBeatWidthChange,
        onContentWidthChange,
    });

    return {
        baseNotes,
        editedClips,
        takeProjections,
        notes,
        openedClipNotes,
        contentWidth,
        originBeat,
        gridOriginBeat,
        mpeExpressionLanes: getMpeExpressionLanesForDeviceTypes(trackDeviceTypes),
    };
}

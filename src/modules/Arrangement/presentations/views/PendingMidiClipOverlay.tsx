import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { getPendingMidiClipPreviewSource } from '#/modules/AiRuntime/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';

import { forEachMidiNoteRect, resolveMidiClipFrame, resolveMidiPitchWindow } from '../../models/InlineMidiGeometry';
import { getRenderedTrackTops } from '../../models/TimelineTrackExtent';
import { timelineEditingStore, type TimelineEditingState } from '../../stores/timelineEditingStore';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { getTimelineRowTracks } from '../../useCases/getTimelineRowTracks';

const source = getPendingMidiClipPreviewSource();

type PendingMidiPreview = NonNullable<ReturnType<typeof source.getSnapshot>>;

function isPreviewTrackShown(
    preview: PendingMidiPreview,
    trackState: TrackStoreState | null,
    editing: TimelineEditingState | null
): boolean {
    const shownTracks = getTimelineRowTracks(trackState?.tracks ?? [], editing?.showHiddenTracks ?? false);
    return shownTracks.some((track) => track.id === preview.trackId && track.kind === 'midi');
}

function isPreviewOutsideViewport(left: number, top: number, width: number, height: number): boolean {
    return left + width <= 0 || top + height <= 0 || width <= 0;
}

export const PendingMidiClipOverlay = () => {
    const preview = useSyncExternalStore(source.subscribeReact, source.getSnapshot);
    const view = useStoreSelector(timelineViewStore, (state) => state);
    const trackState = useStore(trackStore);
    const editing = useStore(timelineEditingStore);
    const automationLanes = useStoreSelector(automationStore, (state) => state?.lanes ?? null);
    const heightMode = useStoreSelector(preferencesStore, (preferences) => preferences?.trackHeight ?? 'normal');
    if (preview === null || view === null) {
        return null;
    }

    if (!isPreviewTrackShown(preview, trackState, editing)) {
        return null;
    }

    const rows = buildTimelineRenderModel({ editing, lanes: automationLanes }, heightMode).tracks;
    const rowIndex = rows.findIndex((row) => row.id === preview.trackId && row.kind === 'midi');
    const row = rows[rowIndex];
    const rowTop = getRenderedTrackTops(rows)[rowIndex];
    if (row === undefined || rowTop === undefined) {
        return null;
    }
    const top = rowTop - view.scrollY;
    const left = preview.startBeat * view.pixelsPerBeat - view.scrollX;
    const width = (preview.endBeat - preview.startBeat) * view.pixelsPerBeat;
    if (isPreviewOutsideViewport(left, top, width, row.height)) {
        return null;
    }

    const frame = resolveMidiClipFrame(false, 0, width, 0, row.height);
    const pitches = resolveMidiPitchWindow(preview.midiNotes, false, frame.contentHeight);
    const notes: Array<{ id: string; x: number; y: number; width: number; height: number }> = [];
    forEachMidiNoteRect(preview, frame, pitches, { inline: false }, (note, box) => {
        notes.push({ id: note.id, ...box });
    });
    return (
        <div
            aria-hidden="true"
            data-testid="pending-midi-clip-overlay"
            className="absolute z-10 overflow-hidden rounded border border-dashed border-lit bg-lit/10 text-lit pointer-events-none"
            style={{ left, top: top + 1, width, height: Math.max(0, row.height - 4), pointerEvents: 'none' }}
        >
            <span className="absolute left-1 top-0 max-w-full truncate text-[11px]">Pending: {preview.name}</span>
            <svg className="absolute inset-0 h-full w-full" aria-hidden="true">
                {notes.map((note) => (
                    <rect
                        key={note.id}
                        x={note.x}
                        y={note.y - 1}
                        width={note.width}
                        height={note.height}
                        fill="currentColor"
                    />
                ))}
            </svg>
        </div>
    );
};

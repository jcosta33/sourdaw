import { type ReactElement, useRef } from 'react';

import { useStore } from '#/infra/store/useStore';
import { markerStore, type MarkerStoreState } from '#/modules/Arrangement/stores';
import {
    defaultTransportState,
    tempoMapStore,
    type TempoMapStoreState,
    transportStore,
} from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import {
    clampManualTailSeconds,
    resolveAutoTailSeconds,
    resolveExportRange,
    resolveProjectRangeTracks,
} from './exportDialogDraft';
import { formatRangeLength } from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';
import { layoutSongPicture, resolveSongExtentBeat } from './exportSongPicture';
import { type DetectedTail } from './useDetectedTail';
import { type ExportDialogDraftModel } from './useExportDialogDraft';
import { useSongPictureWidth } from './useSongPictureWidth';

const emptyMarkers: MarkerStoreState = { markers: [], sections: [] };
const emptyTempoMap: TempoMapStoreState = { changes: [] };

// A track's colour is inked towards the text colour, and what stays out of the export is drawn faint.
const THEME_SHARES =
    '[--picture-ink:72%] [--picture-unlit:0.3] [:root.light_&]:[--picture-ink:78%] [:root.light_&]:[--picture-unlit:0.34]';
const TRACK_INK = 'fill-[color-mix(in_oklab,currentColor_var(--picture-ink),var(--color-text-primary))]';
const MARK = 'fill-lit forced-colors:fill-[CanvasText]';
const TEXT = 'fill-text-secondary text-caption font-medium forced-colors:fill-[CanvasText]';
// The ground the app's other pictures are drawn on, with their recess.
const GROUND =
    'bg-picture-ground shadow-[var(--shadow-picture)] forced-colors:border forced-colors:border-[CanvasText]';

type SongPictureLayout = ReturnType<typeof layoutSongPicture>;

const describeSongPicture = (input: {
    layout: SongPictureLayout;
    fromSeconds: number;
    toSeconds: number;
    tailSeconds: number;
}): string => {
    const { layout } = input;
    const covers =
        `The export covers ${formatRangeLength(input.fromSeconds)} to ${formatRangeLength(input.toSeconds)} ` +
        `with a ${input.tailSeconds.toFixed(2)} s tail.`;
    if (layout.trackCount === 0) {
        return `Song picture: no clips in the project. ${covers}`;
    }
    const sentences = [
        `Song picture. ${covers}`,
        `Tracks with clips that sound in it: ${layout.exportedTrackCount} of ${layout.trackCount}.`,
    ];
    const names = layout.bands.filter((band) => band.inRange).map((band) => band.name);
    if (names.length > 0) {
        sentences.push(`Parts: ${names.join(', ')}.`);
    }
    return sentences.join(' ');
};

const SongPictureBands = ({ bands }: { bands: SongPictureLayout['bands'] }): ReactElement => (
    <>
        {bands.map((band) => (
            <g key={band.id}>
                <rect
                    x={band.x + 0.5}
                    y={24}
                    width={band.width}
                    height={1.5}
                    color={band.color}
                    className={`${TRACK_INK} forced-colors:fill-[CanvasText]`}
                />
                {band.fits ? (
                    <text x={band.x + 1} y={17} className={TEXT}>
                        {band.name}
                    </text>
                ) : null}
            </g>
        ))}
    </>
);

const SongPictureLines = ({ layout }: { layout: SongPictureLayout }): ReactElement => (
    <>
        <g data-layer="unlit" className="opacity-[var(--picture-unlit)] forced-colors:opacity-100">
            {layout.lanes.map((lane) => (
                <path
                    key={lane.id}
                    d={lane.dimPath}
                    color={lane.color}
                    className={`${TRACK_INK} forced-colors:fill-[GrayText]`}
                />
            ))}
        </g>
        {/* The tail takes the room after the range, so whatever lies there is covered. */}
        <rect
            x={layout.endX}
            y={29}
            width={layout.tailWidth}
            height={layout.edgeHeight - 2}
            className="fill-picture-ground forced-colors:fill-[Canvas]"
        />
        <g data-layer="lit">
            {layout.lanes.map((lane) => (
                <path
                    key={lane.id}
                    d={lane.litPath}
                    color={lane.color}
                    className={`${TRACK_INK} forced-colors:fill-[CanvasText]`}
                />
            ))}
        </g>
    </>
);

const SongPictureRangeMarks = ({ layout }: { layout: SongPictureLayout }): ReactElement => {
    const edges = [
        { edge: 'start', x: layout.startX },
        { edge: 'end', x: layout.endX },
    ];

    return (
        <>
            <path data-part="tail" d={layout.tailPath} className={MARK} />
            {layout.showEdges
                ? edges.map(({ edge, x }) => (
                      <rect
                          key={edge}
                          data-edge={edge}
                          x={x - 0.5}
                          y={28}
                          width={1}
                          height={layout.edgeHeight}
                          className={MARK}
                      />
                  ))
                : null}
            {layout.tailLabelX === null ? null : (
                <text x={layout.tailLabelX} y={17} className={TEXT}>
                    Tail
                </text>
            )}
        </>
    );
};

/** The song with what the chosen range will export lit, and the tail after it. A picture, not a control. */
export const ExportDialogSongPicture = ({
    draft,
    view,
    detectedTail,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    detectedTail: DetectedTail | null;
}): ReactElement => {
    const transport = useStore(transportStore, defaultTransportState);
    const tempoMap = useStore(tempoMapStore, emptyTempoMap);
    const { sections, markers } = useStore(markerStore, emptyMarkers);
    const groundRef = useRef<HTMLDivElement>(null);
    const width = useSongPictureWidth(groundRef);

    // The same functions the run calls, so the picture cannot disagree with the files.
    const honorMuted = draft.mode !== 'stems';
    let tailSeconds = clampManualTailSeconds(draft.tailSeconds);
    if (detectedTail) {
        tailSeconds = resolveAutoTailSeconds(detectedTail);
    }
    const { startBeat, durationBeats } = resolveExportRange({
        range: draft.range,
        tracks: view.tracks,
        honorMuted,
        soloMode: view.soloMode,
        loopAvailable: view.loopAvailable,
        loopStart: view.loopStart,
        loopEnd: view.loopEnd,
        marqueeSelection: view.marqueeSelection,
    });
    const range = { startBeat, endBeat: startBeat + durationBeats };
    const exportedTracks = new Set(
        resolveProjectRangeTracks({ tracks: view.tracks, honorMuted, soloMode: view.soloMode })
    );

    const extentBeat = resolveSongExtentBeat({ tracks: view.tracks, sections, rangeEndBeat: range.endBeat });
    const secondsAt = (beat: number): number => secondsBetweenBeats(tempoMap.changes, 0, beat, transport.tempo);
    const layout = layoutSongPicture({
        tracks: view.tracks,
        exportedTracks,
        sections,
        markers,
        range,
        extentBeat,
        songSeconds: secondsAt(extentBeat),
        tailSeconds,
        width,
    });
    const label = describeSongPicture({
        layout,
        fromSeconds: secondsAt(range.startBeat),
        toSeconds: secondsAt(range.endBeat),
        tailSeconds,
    });

    return (
        <div ref={groundRef} className={`-mb-1.5 shrink-0 rounded-sm px-2.5 ${GROUND} ${THEME_SHARES}`}>
            <svg role="img" aria-label={label} viewBox={`0 1 ${width} 102`} className="block h-[102px] w-full">
                <SongPictureBands bands={layout.bands} />
                <SongPictureLines layout={layout} />
                <SongPictureRangeMarks layout={layout} />
                {layout.trackCount === 0 ? (
                    <text x={width / 2} y={72} textAnchor="middle" className={TEXT}>
                        No clips yet
                    </text>
                ) : null}
            </svg>
        </div>
    );
};

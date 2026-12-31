import { type ReactElement, type ReactNode, type RefObject } from 'react';

import { Row } from '#/components/layout';
import { type NoteBlob } from '#/modules/Knead/stores';
import { SongPlayhead } from '#/modules/Transport/presentations/views';

import { PITCH_RAIL_WIDTH } from '../../../helpers/pianoRollConstants';
import { type PianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';

import { buildKneadBeatAxis, type KneadBeatAxis, type KneadBeatAxisSource } from './kneadBeatAxis';
import { KneadDisplayCanvas } from './KneadDisplayCanvas';
import { KneadKeyColumn, KneadStripLabel } from './KneadEditorAxes';
import { KNEAD_STRIP_HEIGHT, type KneadView, kneadSecondsToX } from './kneadEditorModel';
import { KneadNoteOverlay } from './KneadNoteOverlay';
import { KneadPitchReadout } from './KneadPitchReadout';
import { type UseKneadEditorControllerResult } from './useKneadEditorController';
import { useKneadEditorRenderer } from './useKneadEditorRenderer';
import { type KneadViewport } from './useKneadViewport';

function resolvePlayheadX(axis: KneadBeatAxis | null, view: KneadView, songBeat: number): number | null {
    const seconds = axis?.heardSourceSecondsAt(songBeat) ?? null;
    if (seconds === null) {
        return null;
    }
    const x = kneadSecondsToX(view, seconds);
    if (x < 0 || x > view.width) {
        return null;
    }
    return x;
}

type KneadCanvasElementsProps = { view: KneadView; beatSource: KneadBeatAxisSource; children: ReactNode };

/** What lies over the canvas as elements, so that moving it repaints nothing. */
function KneadCanvasElements({ view, beatSource, children }: KneadCanvasElementsProps): ReactElement {
    // Built here, not in the playhead's read, which runs on every frame of playback.
    const axis = buildKneadBeatAxis(beatSource);

    return (
        <div
            className="pointer-events-none absolute top-0 z-20 overflow-hidden"
            style={{ left: PITCH_RAIL_WIDTH, width: view.width, height: view.height }}
        >
            <SongPlayhead resolveX={(songBeat) => resolvePlayheadX(axis, view, songBeat)} />
            {children}
        </div>
    );
}

type KneadEditorViewportProps = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    scrollerRef: RefObject<HTMLDivElement | null>;
    viewport: KneadViewport;
    /** The notes on the display; none while there is nothing to edit. */
    blobs: readonly NoteBlob[];
    color: string;
    keyRoot: number;
    scaleName: string;
    beatSource: KneadBeatAxisSource;
    controller: UseKneadEditorControllerResult;
    pointed: PianoRollPointedSignal;
    /** What the display says in place of notes. */
    children: ReactNode;
};

export const KneadEditorViewport = ({
    canvasRef,
    scrollerRef,
    viewport,
    blobs,
    color,
    keyRoot,
    scaleName,
    beatSource,
    controller,
    pointed,
    children,
}: KneadEditorViewportProps): ReactElement => {
    const { view, contentHeight, timeWidth } = viewport;
    const hasNotes = blobs.length > 0;

    useKneadEditorRenderer({ canvasRef, view, blobs, color, keyRoot, scaleName, beatSource });

    return (
        <>
            <div className="relative min-h-0 w-full flex-1">
                <div
                    ref={scrollerRef}
                    data-knead-scroller=""
                    className="absolute inset-0 overflow-auto"
                    onScroll={viewport.handleScroll}
                >
                    <Row
                        align="stretch"
                        className="min-w-full"
                        style={{ width: PITCH_RAIL_WIDTH + timeWidth, height: contentHeight }}
                    >
                        <KneadKeyColumn
                            hasNotes={hasNotes}
                            rowHeight={view.rowHeight}
                            contentHeight={contentHeight}
                            keyRoot={keyRoot}
                            scaleName={scaleName}
                            pointed={pointed}
                        />
                        <div className="relative shrink-0" style={{ width: timeWidth }}>
                            <KneadDisplayCanvas canvasRef={canvasRef} controller={controller} />
                        </div>
                    </Row>
                </div>
                <KneadCanvasElements view={view} beatSource={beatSource}>
                    <KneadNoteOverlay
                        blob={controller.activeBlob}
                        view={view}
                        keyRoot={keyRoot}
                        scaleName={scaleName}
                    />
                </KneadCanvasElements>
                {hasNotes ? <KneadStripLabel top={view.height - KNEAD_STRIP_HEIGHT} /> : null}
                {children}
            </div>
            <KneadPitchReadout blob={controller.activeBlob} />
        </>
    );
};

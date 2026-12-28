import { type KeyboardEventHandler, type ReactElement, useRef, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { kneadStore } from '#/modules/Knead/stores';
import { hostsKnead } from '#/modules/Knead/useCases';
import { projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { useTracks } from '../../hooks/useTracks';

import { KneadPitchRail, KneadTimeRuler } from './knead/KneadEditorAxes';
import { KneadPitchReadout } from './knead/KneadPitchReadout';
import { KNEAD_PITCH_RAIL_WIDTH } from './knead/kneadEditorModel';
import { KneadEditorToolbar } from './knead/KneadEditorToolbar';
import { useKneadEditorController } from './knead/useKneadEditorController';
import { KneadEditorOverlay } from './KneadEditorOverlay';
import {
    getLogicalCanvasWidth,
    getVisibleBlobSpan,
    resolveClipWindow,
    type KneadDragState,
} from './kneadWindowGeometry';

const defaultTempoMapState = { changes: [] };

export const KneadEditor = ({ trackId, clipId }: { trackId: string; clipId: string }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const { tracks } = useTracks();
    const [zoom, setZoom] = useState(1.0);
    const [isDragging, setIsDragging] = useState(false);
    const [hoveredBlobId, setHoveredBlobId] = useState<string | null>(null);
    const dragStartRef = useRef<KneadDragState | null>(null);

    const track = tracks.find((time) => time.id === trackId);
    const hasKnead = hostsKnead(track?.devices ?? []);
    const kneadStoreState = useStore(kneadStore, {
        activeClipId: null,
        clips: {},
        contours: {},
        isAnalyzing: false,
        analysisProgress: 0,
    });
    const transportState = useStore(transportStore, defaultTransportState);
    const tempoMapState = useStore(tempoMapStore, defaultTempoMapState);
    const { keyRoot, scaleName } = useStore(projectStore);
    const kneadState = kneadStoreState.clips[clipId];
    const contour = kneadStoreState.contours[clipId];
    const tempoChanges = tempoMapState.changes;
    // Stored blob times are source time. The editable window is the source
    // entry offset at the clip-start tempo and the clip's span integrated over
    // the tempo map; every Knead x coordinate is mapped relative to it.
    const clipWindow = resolveClipWindow(track, clipId, tempoChanges, transportState.tempo);
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    const pixelsPerSecond = 300 * zoom;
    const logicalCanvasWidth = getLogicalCanvasWidth(clipWindow.windowDurationSeconds, zoom);
    const visibleSourceWindow = {
        startSeconds: clipWindow.windowStartSeconds,
        endSeconds: clipWindow.windowEndSeconds,
    };
    const visibleBlobs = kneadState
        ? kneadState.blobs
              .filter((blob) => getVisibleBlobSpan(blob, visibleSourceWindow, pixelsPerSecond) !== null)
              .sort((left, right) => left.startTime - right.startTime)
        : [];
    const firstVisibleBlobId = visibleBlobs[0]?.id ?? null;
    const activeBlob = visibleBlobs.find((blob) => blob.id === hoveredBlobId);

    const { handlePointerDown, handlePointerMove, handlePointerUp, analysisStatus, retryAnalysis } =
        useKneadEditorController({
            canvasRef,
            dragStartRef,
            clipId,
            audioBufferId: clip?.audioBufferId,
            fileId: clip?.fileId,
            hasKnead,
            kneadState,
            contour,
            zoom,
            transportState,
            tempoChanges,
            clipStartBeat: clipWindow.clipStartBeat,
            windowStartSeconds: clipWindow.windowStartSeconds,
            windowDurationSeconds: clipWindow.windowDurationSeconds,
            hoveredBlobId,
            isDragging,
            setIsDragging,
            setHoveredBlobId,
        });

    const handleCanvasFocus = (): void => {
        setHoveredBlobId((current) => {
            if (current && visibleBlobs.some((blob) => blob.id === current)) {
                return current;
            }
            return firstVisibleBlobId;
        });
    };

    const handleCanvasBlur = (): void => {
        if (!isDragging) {
            setHoveredBlobId(null);
        }
    };

    const handleCanvasPointerLeave = (): void => {
        if (!isDragging && document.activeElement !== canvasRef.current) {
            setHoveredBlobId(null);
        }
    };

    const handleCanvasKeyDown: KeyboardEventHandler<HTMLCanvasElement> = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
            return;
        }
        const firstBlob = visibleBlobs[0];
        const lastBlob = visibleBlobs[visibleBlobs.length - 1];
        if (!firstBlob || !lastBlob) {
            return;
        }
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        setHoveredBlobId((current) => {
            const currentIndex = visibleBlobs.findIndex((blob) => blob.id === current);
            if (currentIndex === -1) {
                return direction > 0 ? firstBlob.id : lastBlob.id;
            }
            const nextIndex = (currentIndex + direction + visibleBlobs.length) % visibleBlobs.length;
            return visibleBlobs[nextIndex]?.id ?? current;
        });
    };

    return (
        <Stack grow className="w-full relative bg-surface-sunken overflow-hidden" ref={containerRef}>
            <KneadEditorToolbar
                clipId={clipId}
                hasKnead={hasKnead}
                kneadState={kneadState}
                contour={contour}
                keyRoot={keyRoot}
                scaleName={scaleName}
                zoom={zoom}
                onZoomChange={setZoom}
            />
            <div className="min-h-0 w-full flex-1 overflow-auto pt-10">
                <Row align="stretch" className="h-full" style={{ width: KNEAD_PITCH_RAIL_WIDTH + logicalCanvasWidth }}>
                    <KneadPitchRail kneadState={kneadState} />
                    <Stack shrink={false} className="min-h-0" style={{ width: logicalCanvasWidth }}>
                        <KneadTimeRuler
                            durationSeconds={clipWindow.windowDurationSeconds}
                            pixelsPerSecond={pixelsPerSecond}
                            width={logicalCanvasWidth}
                        />
                        <div className="relative min-h-0 flex-1">
                            <canvas
                                ref={canvasRef}
                                tabIndex={0}
                                aria-label="Knead pitch editor. Shows note lanes against clip time in seconds. Use Arrow Up and Arrow Down to move between notes."
                                aria-describedby="knead-pitch-readout"
                                className="block cursor-crosshair outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden"
                                onPointerDown={handlePointerDown}
                                onPointerMove={handlePointerMove}
                                onPointerUp={handlePointerUp}
                                onPointerLeave={handleCanvasPointerLeave}
                                onFocus={handleCanvasFocus}
                                onBlur={handleCanvasBlur}
                                onKeyDown={handleCanvasKeyDown}
                            />
                        </div>
                    </Stack>
                </Row>
            </div>
            <KneadPitchReadout blob={activeBlob} />
            <KneadEditorOverlay
                hasKnead={hasKnead}
                trackId={trackId}
                kneadState={kneadState}
                contour={contour}
                analysisProgress={kneadStoreState.analysisProgress}
                analysisStatus={analysisStatus}
                onRetryAnalysis={retryAnalysis}
            />
        </Stack>
    );
};

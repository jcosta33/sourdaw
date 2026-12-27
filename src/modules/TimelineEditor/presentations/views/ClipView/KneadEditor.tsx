import { type ReactElement, useRef, useState } from 'react';

import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { kneadStore } from '#/modules/Knead/stores';
import { hostsKnead } from '#/modules/Knead/useCases';
import { projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { useTracks } from '../../hooks/useTracks';

import { KneadEditorToolbar } from './knead/KneadEditorToolbar';
import { useKneadEditorController } from './knead/useKneadEditorController';
import { KneadEditorOverlay } from './KneadEditorOverlay';
import { resolveClipWindow, type KneadDragState } from './kneadWindowGeometry';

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
            <div className="flex-1 w-full relative overflow-auto pt-10">
                <canvas
                    ref={canvasRef}
                    className="absolute top-0 left-0 cursor-crosshair"
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                />
            </div>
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

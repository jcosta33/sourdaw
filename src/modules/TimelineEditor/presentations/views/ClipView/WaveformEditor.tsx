import { type ReactElement, useRef, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import {
    defaultTrackState,
    defaultWarpStateStoreState,
    getWarpState,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';

import { useWaveformAudioDrop } from './waveform/useWaveformAudioDrop';
import { useWaveformEditorRenderer } from './waveform/useWaveformEditorRenderer';
import { useWaveformMarkerDrag } from './waveform/useWaveformMarkerDrag';
import { WaveformContextMenu, useWaveformContextMenu } from './waveform/WaveformContextMenu';
import { WaveformEditorToolbar } from './waveform/WaveformEditorToolbar';
import { type WaveformEditorProps, type WaveformWarpState } from './waveform/waveformModel';

// Read through the subscribed snapshot so the compiler's memoization can see
// which store write invalidates the overlay; getWarpState would hide that input.
const readWaveformWarpState = (clipId: string, snapshot: typeof defaultWarpStateStoreState): WaveformWarpState =>
    snapshot.states[clipId] ?? getWarpState(clipId);

export const WaveformEditor = ({ clipId, audioBufferId }: WaveformEditorProps): ReactElement => {
    // Reactive subscriptions: trackStore for the stale-safe track lookup, warpStateStore
    // so undo, collab sync and external warp writes re-render the open clip.
    const trackState = useStore(trackStore, defaultTrackState);
    const warpStateSnapshot = useStore(warpStateStore, defaultWarpStateStoreState);
    const projectBaseTempo = useStore(transportStore, defaultTransportState).tempo;
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const [zoom, setZoom] = useState(1);
    const drop = useWaveformAudioDrop({ clipId, audioBufferId });
    const storedWarpState: WaveformWarpState = readWaveformWarpState(clipId, warpStateSnapshot);
    const beatWidth = Math.max(1, 40 * zoom);
    const bufferId = audioBufferId ?? clipId;
    const markerDrag = useWaveformMarkerDrag({
        clipId,
        canvasRef,
        containerRef,
        storedWarpState,
        beatWidth,
    });
    useWaveformEditorRenderer({
        canvasRef,
        containerRef,
        bufferId,
        zoom,
        bufferVersion: drop.bufferVersion,
        warpState: markerDrag.warpState,
        beatWidth,
        projectBaseTempo,
    });
    const contextMenu = useWaveformContextMenu();
    const { warpState } = markerDrag;
    return (
        <Stack grow className="overflow-hidden">
            <WaveformEditorToolbar clipId={clipId} zoom={zoom} onZoomChange={setZoom} warpState={warpState} />
            <div
                ref={containerRef}
                className={cn('flex-1 overflow-auto relative', drop.isDragging && 'ring-2 ring-primary ring-inset')}
                onDragOver={drop.handleDragOver}
                onDragLeave={drop.handleDragLeave}
                onDrop={drop.handleDrop}
            >
                <canvas
                    ref={canvasRef}
                    className={markerDrag.isDraggingMarker ? 'cursor-ew-resize' : 'cursor-crosshair'}
                    aria-label="Waveform editor"
                    onPointerDown={markerDrag.handlePointerDown}
                    onPointerMove={markerDrag.handlePointerMove}
                    onPointerUp={markerDrag.finishMarkerDrag}
                    onPointerCancel={markerDrag.cancelMarkerDrag}
                    onLostPointerCapture={markerDrag.finishMarkerDrag}
                    onDoubleClick={markerDrag.handleDoubleClick}
                    onContextMenu={contextMenu.openContextMenu}
                />
                {drop.isDragging ? (
                    <Row justify="center" className="absolute inset-0 bg-primary/10 pointer-events-none">
                        <span className="text-sm font-medium text-primary">Drop audio file here</span>
                    </Row>
                ) : null}
            </div>
            {contextMenu.menu ? (
                <WaveformContextMenu
                    menu={contextMenu.menu}
                    menuRef={contextMenu.menuRef}
                    clipId={clipId}
                    audioBufferId={audioBufferId}
                    warpEnabled={warpState.enabled}
                    tracks={trackState.tracks}
                    onClose={contextMenu.closeContextMenu}
                />
            ) : null}
        </Stack>
    );
};

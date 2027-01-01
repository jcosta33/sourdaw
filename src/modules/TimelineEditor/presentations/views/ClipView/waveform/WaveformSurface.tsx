import { type MouseEvent, type ReactElement, useRef } from 'react';

import { buildWaveformTimeline, type WaveformTimelineInput } from '../../../helpers/waveformTimeline';
import { type useWarpMarkerDragPreview } from '../../../hooks/useWarpMarkerDragPreview';
import { type WaveformSourceAudio } from '../../../renderers/waveform/waveformScene';

import { openUnlessDragged } from './openUnlessDragged';
import { type useWaveformAudioDrop } from './useWaveformAudioDrop';
import { useWaveformEditorRenderer } from './useWaveformEditorRenderer';
import { useWaveformGripDrag } from './useWaveformGripDrag';
import { useWaveformMarkerDrag } from './useWaveformMarkerDrag';
import { useWaveformSource } from './useWaveformSource';
import { WaveformCanvasArea } from './WaveformCanvasArea';
import { WaveformGripLayer } from './WaveformGripLayer';
import { WaveformLevelRail } from './WaveformLevelRail';
import { type WaveformWarpState } from './waveformModel';

type WaveformSurfaceProps = {
    clipId: string;
    bufferId: string;
    zoom: number;
    warpState: WaveformWarpState;
    preview: ReturnType<typeof useWarpMarkerDragPreview>;
    drop: ReturnType<typeof useWaveformAudioDrop>;
    onContextMenu: (event: MouseEvent<HTMLElement>) => void;
};

const describeSourceAudio = (
    bufferId: string,
    buffer: AudioBuffer | null,
    secondsPerBeat: number
): WaveformSourceAudio | null => {
    if (!buffer) {
        return null;
    }
    return {
        bufferId,
        lengthSamples: buffer.length,
        sampleRate: buffer.sampleRate,
        samplesPerBeat: secondsPerBeat * buffer.sampleRate,
    };
};

/** Fills the surface while a file is held over it. */
const DropFill = (): ReactElement => (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[var(--color-choice-fill)]" />
);

export const WaveformSurface = (props: WaveformSurfaceProps): ReactElement => {
    const { clipId, bufferId, zoom, warpState, preview, drop, onContextMenu } = props;
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const scrollerRef = useRef<HTMLDivElement>(null);
    const leftBeatRef = useRef(0);
    const layerRef = useRef<HTMLDivElement>(null);
    const source = useWaveformSource({ clipId, bufferId });
    const beatWidth = Math.max(1, 40 * zoom);
    const grips = useWaveformGripDrag({ clip: source.clip, beatWidth, trackRef: layerRef });

    const timelineInput: WaveformTimelineInput = {
        clip: grips.shownClip,
        warpState,
        sourceDurationSeconds: source.buffer?.duration ?? null,
        clock: source.clock,
    };
    const timeline = buildWaveformTimeline(timelineInput);
    const markerDrag = useWaveformMarkerDrag({
        clipId,
        canvasRef,
        leftBeatRef,
        markerDrag: preview,
        warpState,
        timeline,
        readOriginBeat: (moved, passId) =>
            buildWaveformTimeline({ ...timelineInput, warpState: moved }).originBeatOfPass(passId),
        beatWidth,
    });
    const viewport = useWaveformEditorRenderer({
        clipId,
        canvasRef,
        scrollerRef,
        leftBeatRef,
        layerRef,
        scene: {
            timeline,
            clip: grips.shownClip,
            audio: describeSourceAudio(bufferId, source.buffer, (60 / source.clock.tempo) * timeline.stretchRatio),
            envelope: source.envelope,
            warpState,
            color: source.color,
            formatPosition: source.formatPosition,
        },
        beatWidth,
        shiftBeats: markerDrag.shiftBeats,
    });

    const openMenu = (event: MouseEvent<HTMLElement>) => openUnlessDragged(event, [grips, markerDrag], onContextMenu);

    return (
        <div
            className="relative flex min-h-0 flex-1"
            onDragOver={drop.handleDragOver}
            onDragLeave={drop.handleDragLeave}
            onDrop={drop.handleDrop}
        >
            <WaveformLevelRail height={viewport.size.height} clipGain={source.clip?.gain ?? null} />
            <WaveformCanvasArea
                scrollerRef={scrollerRef}
                onScroll={viewport.handleScroll}
                spacerWidth={viewport.spacerWidth}
                isDraggingFile={drop.isDragging}
                hasAudio={source.buffer !== null}
                canvasRef={canvasRef}
                markerDrag={markerDrag}
                onContextMenu={openMenu}
                size={viewport.size}
                layerRef={layerRef}
            >
                <WaveformGripLayer
                    source={source}
                    grips={grips}
                    beatWidth={beatWidth}
                    width={viewport.size.width}
                    height={viewport.size.height}
                    warp={{ ...warpState, timeline }}
                    onContextMenu={openMenu}
                />
            </WaveformCanvasArea>
            {drop.isDragging ? <DropFill /> : null}
        </div>
    );
};

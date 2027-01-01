import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Row } from '#/components/layout';
import { readTempoAtBeat, type TempoSourceClock } from '#/modules/Transport/stores';

import { cancelTransientDetection } from '../../useCases/elasticAudio/cancelTransientDetection';
import { resolveAudibleSourceSpans } from '../../useCases/elasticAudio/resolveAudibleSourceSpans';

import { useElasticEditorActions } from './elasticEditorActions';
import { resolveClipSourceTempo } from './elasticEditorPanelModel';
import { ElasticEditorPanelView } from './ElasticEditorPanelView';
import { type DrawArgs, drawWaveform } from './elasticEditorWaveform';
import { type ElasticEditorPanelSource, useElasticEditorPanelSource } from './useElasticEditorPanelSource';
import {
    type ElasticEditorPanelView as ElasticEditorPanelViewState,
    useElasticEditorPanelView,
} from './useElasticEditorPanelView';

type ElasticEditorWaveformHookInput = {
    source: ElasticEditorPanelSource;
    view: ElasticEditorPanelViewState;
};

function invalidateDetectRequest(request: { current: number }): void {
    request.current += 1;
}

function useElasticEditorWaveform({ source, view }: ElasticEditorWaveformHookInput): void {
    const { clipId, warpState, clip, tempo, tempoMapChanges } = source;
    const {
        zoom,
        beatWidth,
        viewScrollLeft,
        sourceFrameKey,
        canvasRef,
        containerRef,
        previousDrawingRef,
        scrolledToWindowRef,
    } = view;

    useEffect(() => {
        const playbackClock: TempoSourceClock = { tempo, changes: tempoMapChanges };
        const sourceTempo = resolveClipSourceTempo({
            originalTempo: warpState.originalTempo,
            markerCount: warpState.markers.length,
            baseTempo: tempo,
            clipStartTempo: readTempoAtBeat({ beat: clip?.startBeat ?? 0, clock: playbackClock }),
        });
        const audibleSpans = resolveAudibleSourceSpans(clip, sourceTempo, playbackClock);
        const args: DrawArgs = {
            canvasRef,
            containerRef,
            previousDrawingRef,
            beatWidth,
            warpState,
            clipAudioBufferId: clip?.audioBufferId ?? null,
            audibleSpans,
            tempo: sourceTempo,
            projectBaseTempo: tempo,
            scrollKey: `${sourceFrameKey}:${audibleSpans[0]?.startBeats ?? 0}`,
            scrolledToWindowRef,
            viewScrollLeft,
        };
        // Paint in the next frame, so a marker commit's task never also pays for the canvas;
        // a newer change cancels this frame and the latest arguments win.
        const frame = requestAnimationFrame(() => drawWaveform(args));
        const canvas = canvasRef.current;
        const invalidate = (): void => {
            previousDrawingRef.current = null;
        };
        const restore = (): void => {
            invalidate();
            drawWaveform(args);
        };
        canvas?.addEventListener('contextlost', invalidate);
        canvas?.addEventListener('contextrestored', restore);
        return () => {
            cancelAnimationFrame(frame);
            canvas?.removeEventListener('contextlost', invalidate);
            canvas?.removeEventListener('contextrestored', restore);
        };
    }, [
        clipId,
        zoom,
        warpState,
        beatWidth,
        viewScrollLeft,
        clip,
        tempo,
        tempoMapChanges,
        sourceFrameKey,
        canvasRef,
        containerRef,
        previousDrawingRef,
        scrolledToWindowRef,
    ]);
}

export const ElasticEditorPanel = (): ReactElement => {
    const source = useElasticEditorPanelSource();
    const view = useElasticEditorPanelView(source);
    const [detectionStatus, setDetectionStatus] = useState('');
    const detectRequest = useRef(0);
    useEffect(() => {
        setDetectionStatus('');
        return () => {
            invalidateDetectRequest(detectRequest);
            if (source.clipId) {
                cancelTransientDetection(source.clipId);
            }
        };
    }, [source.clipId]);

    useElasticEditorWaveform({ source, view });

    const actions = useElasticEditorActions({
        ...source,
        ...view,
        setDetectionStatus,
        detectRequest,
    });

    if (source.clip === null || source.clip.type !== 'audio') {
        return (
            <Row justify="center" className="h-full p-6 text-center">
                <div>
                    <div className="text-sm text-muted-foreground">Select an audio clip to open the Elastic editor</div>
                    <div className="mt-2 text-[11px] text-muted-foreground/70">
                        Detect transients, correct them manually, then quantize to the grid.
                    </div>
                </div>
            </Row>
        );
    }

    return <ElasticEditorPanelView source={source} view={view} actions={actions} detectionStatus={detectionStatus} />;
};

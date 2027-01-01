import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { type ElasticEditorActions } from './elasticEditorActions';
import { ElasticEditorDetailStrip } from './ElasticEditorDetailStrip';
import { countMarkers } from './elasticEditorPanelModel';
import { ElasticEditorToolbar } from './ElasticEditorToolbar';
import { type ElasticEditorPanelSource } from './useElasticEditorPanelSource';
import { type ElasticEditorPanelView as ElasticEditorPanelViewState } from './useElasticEditorPanelView';

type ElasticEditorPanelViewProps = {
    source: ElasticEditorPanelSource;
    view: ElasticEditorPanelViewState;
    actions: ElasticEditorActions;
    detectionStatus: string;
};

export const ElasticEditorPanelView = ({
    source,
    view,
    actions,
    detectionStatus,
}: ElasticEditorPanelViewProps): ReactElement | null => {
    const clip = source.clip;
    if (clip === null || clip.type !== 'audio') {
        return null;
    }
    const { containerRef, canvasRef } = view;
    const counts = countMarkers(source.warpState.markers);
    const hasDetectedMarkers = source.storedWarpState.markers.some((marker) => marker.origin === 'transient-auto');
    const quantizeDisabled = !hasDetectedMarkers || source.elasticState.redetectingClipId === source.clipId;

    return (
        <Stack
            className="h-full overflow-hidden outline-none"
            tabIndex={-1}
            onKeyDown={actions.onPanelKeyDown}
            data-testid="elastic-editor-panel"
        >
            <ElasticEditorToolbar
                clipName={clip.name}
                trackName={source.trackName}
                tool={source.elasticState.tool}
                onToolClick={actions.onToolClick}
                sensitivity={source.transientSensitivity}
                onSensitivityChange={actions.onSensitivityChange}
                onDetect={actions.onDetect}
                onQuantize={actions.onQuantize}
                quantizeDisabled={quantizeDisabled}
                stretchMode={source.warpState.stretchMode}
                onStretchMode={actions.onStretchMode}
                algorithm={source.warpSnapshot.defaultAlgorithm}
                onAlgorithm={actions.onAlgorithm}
                zoom={view.zoom}
                onZoomChange={view.setZoom}
            />
            <div ref={containerRef} className="relative flex-1 overflow-auto" onScroll={actions.onScroll}>
                <canvas
                    ref={canvasRef}
                    className="cursor-crosshair outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                    tabIndex={0}
                    aria-label="Elastic waveform canvas"
                    data-testid="elastic-waveform-canvas"
                    onPointerDown={actions.onPointerDown}
                    onPointerMove={actions.onPointerMove}
                    onPointerUp={actions.onPointerUp}
                    onPointerCancel={actions.cancelMarkerDrag}
                    onLostPointerCapture={actions.finishMarkerDrag}
                    onContextMenu={actions.onContextMenu}
                />
            </div>
            <ElasticEditorDetailStrip counts={counts} detectionStatus={detectionStatus} />
        </Stack>
    );
};

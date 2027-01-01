import { type ReactElement, type RefCallback, useRef, useState } from 'react';

import { Stack } from '#/components/layout';
import { type NoteBlob } from '#/modules/Knead/stores';

import { createPianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';

import { KneadEditorToolbar } from './knead/KneadEditorToolbar';
import { KneadEditorViewport } from './knead/KneadEditorViewport';
import { returnFocusToDisplay } from './knead/returnFocusToDisplay';
import { useKneadClipSources } from './knead/useKneadClipSources';
import { useKneadEditorController } from './knead/useKneadEditorController';
import { useKneadViewport } from './knead/useKneadViewport';
import { KneadEditorOverlay } from './KneadEditorOverlay';
import { type KneadDragState } from './kneadWindowGeometry';

const NO_BLOBS: readonly NoteBlob[] = [];

export const KneadEditor = ({ trackId, clipId }: { trackId: string; clipId: string }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [zoom, setZoom] = useState(1.0);
    const [isDragging, setIsDragging] = useState(false);
    const [hoveredBlobId, setHoveredBlobId] = useState<string | null>(null);
    const dragStartRef = useRef<KneadDragState | null>(null);
    const [pointed] = useState(createPianoRollPointedSignal);
    const sources = useKneadClipSources(trackId, clipId);
    const { clip, hasKnead, kneadState, contour, keyRoot, scaleName } = sources;

    let editableBlobs = NO_BLOBS;
    if (hasKnead && kneadState) {
        editableBlobs = kneadState.blobs;
    }
    const viewport = useKneadViewport({ clipId, scrollerRef, blobs: editableBlobs, zoom, window: sources.window });
    const controller = useKneadEditorController({
        canvasRef,
        dragStartRef,
        clipId,
        audioBufferId: clip?.audioBufferId,
        fileId: clip?.fileId,
        hasKnead,
        kneadState,
        contour,
        view: viewport.view,
        revealBlob: viewport.revealBlob,
        hoveredBlobId,
        isDragging,
        setIsDragging,
        setHoveredBlobId,
        pointed,
    });

    const focusReturnRef: RefCallback<HTMLButtonElement> = (button) => () => returnFocusToDisplay(button, canvasRef);

    return (
        <Stack grow className="w-full relative bg-surface-sunken overflow-hidden">
            <KneadEditorToolbar
                clipId={clipId}
                hasKnead={hasKnead}
                kneadState={kneadState}
                contour={contour}
                keyRoot={keyRoot}
                scaleName={scaleName}
                zoom={zoom}
                onZoomChange={setZoom}
                commitButtonRef={focusReturnRef}
            />
            <KneadEditorViewport
                canvasRef={canvasRef}
                scrollerRef={scrollerRef}
                viewport={viewport}
                blobs={editableBlobs}
                color={sources.color}
                keyRoot={keyRoot}
                scaleName={scaleName}
                beatSource={sources.beatSource}
                controller={controller}
                pointed={pointed}
            >
                <KneadEditorOverlay
                    hasKnead={hasKnead}
                    trackId={trackId}
                    kneadState={kneadState}
                    contour={contour}
                    analysisProgress={sources.analysisProgress}
                    analysisStatus={controller.analysisStatus}
                    onRetryAnalysis={controller.retryAnalysis}
                    buttonRef={focusReturnRef}
                />
            </KneadEditorViewport>
        </Stack>
    );
};

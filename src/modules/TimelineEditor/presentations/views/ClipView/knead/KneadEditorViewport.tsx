import { type ReactElement, type RefObject } from 'react';

import { Row, Stack } from '#/components/layout';
import { type KneadClipState } from '#/modules/Knead/stores';

import { getLogicalCanvasWidth } from '../kneadWindowGeometry';

import { KneadPitchRail, KneadTimeRuler } from './KneadEditorAxes';
import { KNEAD_PITCH_RAIL_WIDTH } from './kneadEditorModel';
import { KneadPitchReadout } from './KneadPitchReadout';
import { type UseKneadEditorControllerResult } from './useKneadEditorController';

type KneadEditorViewportProps = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    kneadState: KneadClipState | undefined;
    durationSeconds: number;
    zoom: number;
    controller: UseKneadEditorControllerResult;
};

export const KneadEditorViewport = ({
    canvasRef,
    kneadState,
    durationSeconds,
    zoom,
    controller,
}: KneadEditorViewportProps): ReactElement => {
    const pixelsPerSecond = 300 * zoom;
    const logicalCanvasWidth = getLogicalCanvasWidth(durationSeconds, zoom);

    return (
        <>
            <div className="min-h-0 w-full flex-1 overflow-auto pt-10">
                <Row align="stretch" className="h-full" style={{ width: KNEAD_PITCH_RAIL_WIDTH + logicalCanvasWidth }}>
                    <KneadPitchRail kneadState={kneadState} />
                    <Stack shrink={false} className="min-h-0" style={{ width: logicalCanvasWidth }}>
                        <KneadTimeRuler
                            durationSeconds={durationSeconds}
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
                                onPointerDown={controller.handlePointerDown}
                                onPointerMove={controller.handlePointerMove}
                                onPointerUp={controller.handlePointerUp}
                                onPointerLeave={controller.handleCanvasPointerLeave}
                                onFocus={controller.handleCanvasFocus}
                                onBlur={controller.handleCanvasBlur}
                                onKeyDown={controller.handleCanvasKeyDown}
                            />
                        </div>
                    </Stack>
                </Row>
            </div>
            <KneadPitchReadout blob={controller.activeBlob} />
        </>
    );
};

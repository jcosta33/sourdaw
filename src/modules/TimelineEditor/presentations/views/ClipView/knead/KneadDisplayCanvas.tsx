import { type ReactElement, type RefObject } from 'react';

import { PITCH_RAIL_WIDTH } from '../../../../helpers/pianoRollConstants';

import { type UseKneadEditorControllerResult } from './useKneadEditorController';

type KneadDisplayCanvasProps = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    controller: UseKneadEditorControllerResult;
};

/** The canvas that stays in view while the clip scrolls under it. */
export const KneadDisplayCanvas = ({ canvasRef, controller }: KneadDisplayCanvasProps): ReactElement => (
    <canvas
        ref={canvasRef}
        tabIndex={0}
        aria-label="Knead pitch editor. Shows notes on piano rows against the clip's bars and beats. Use Arrow Up and Arrow Down to move between notes."
        aria-describedby="knead-pitch-readout"
        className="sticky top-0 block cursor-crosshair outline-none focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
        style={{ left: PITCH_RAIL_WIDTH }}
        onPointerDown={controller.handlePointerDown}
        onPointerMove={controller.handlePointerMove}
        onPointerUp={controller.handlePointerUp}
        onPointerCancel={controller.handlePointerUp}
        onLostPointerCapture={controller.handlePointerUp}
        onPointerLeave={controller.handleCanvasPointerLeave}
        onFocus={controller.handleCanvasFocus}
        onBlur={controller.handleCanvasBlur}
        onKeyDown={controller.handleCanvasKeyDown}
    />
);

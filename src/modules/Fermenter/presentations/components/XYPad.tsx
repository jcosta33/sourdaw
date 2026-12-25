import { type ReactElement, useId } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { usePadDrag } from '../hooks/usePadDrag';

import { formatPercent } from './knobValueText';
import { PAD_SCREEN_CLASS_NAME, PadArtwork } from './PadArtwork';

type XYPadProps = {
    /** Accessible name of the pad. */
    name: string;
    /** Tells a screen reader which other controls set the same values. */
    description: string;
    xValue: number;
    yValue: number;
    xLabel?: string;
    yLabel?: string;
    /** Starts a drag; `false` refuses it. */
    onGestureStart: () => boolean;
    /** Previews one pointer sample; `false` ends the drag. */
    onPointerChange: (x: number, y: number) => boolean;
    /** Writes a released drag; its owner reports a failure. */
    onGestureEnd: () => void;
    onGestureCancel: () => void;
};

// The shadow is the ground's own colour, so the patch fades out over the dot's halo instead of cutting it square.
// It stops short of the pad's recess, which it would otherwise paint out next to each label.
const LABEL_CLASS =
    'absolute bg-screen shadow-[0_0_4px_3px] shadow-(color:--color-screen) text-[11px] leading-[14px] text-screen-label';

export const XYPad = ({
    name,
    description,
    xValue,
    yValue,
    xLabel = 'X',
    yLabel = 'Y',
    onGestureStart,
    onPointerChange,
    onGestureEnd,
    onGestureCancel,
}: XYPadProps): ReactElement => {
    const descriptionId = useId();
    const sentence = `${xLabel} ${formatPercent(xValue)}, ${yLabel} ${formatPercent(yValue)}`;
    const drag = usePadDrag({
        xValue,
        yValue,
        spoken: sentence,
        onGestureStart,
        onPointerChange,
        onGestureEnd,
        onGestureCancel,
    });

    return (
        <div
            role="group"
            aria-label={name}
            aria-describedby={descriptionId}
            className={cn(PAD_SCREEN_CLASS_NAME, 'h-[150px] shrink-0', FORCED_EDGE_CLASS_NAME)}
            style={{ cursor: 'crosshair', touchAction: 'none' }}
            {...drag.handlers}
        >
            <PadArtwork x={xValue} y={yValue}>
                <span className={`${LABEL_CLASS} top-[7px] left-2.5`}>{yLabel}</span>
                <span className={`${LABEL_CLASS} right-2.5 bottom-[7px]`}>{xLabel}</span>
            </PadArtwork>
            <span id={descriptionId} hidden>
                {description}
            </span>
            {/* One text node, read whole. It keeps its words while a drag is live, so a drag is spoken once. */}
            <span className="sr-only" aria-live="polite" aria-atomic="true">
                {drag.heldSpoken ?? sentence}
            </span>
        </div>
    );
};

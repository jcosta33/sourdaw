import { type ReactElement, useId, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { usePadDrag } from '../hooks/usePadDrag';
import { useReleaseSpeech } from '../hooks/useReleaseSpeech';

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

type PadPair = { x: number; y: number };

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

    // The pair the pad's last drag released, which is all it says aloud: a value set any other way is said by
    // whatever set it. It is dropped once the values have left it.
    const [released, setReleased] = useReleaseSpeech<PadPair>();
    if (released !== null && (released.x !== xValue || released.y !== yValue)) {
        setReleased(null);
    }
    // Where this drag has put the values, once it has moved them.
    const movedRef = useRef<PadPair | null>(null);

    const drag = usePadDrag({
        xValue,
        yValue,
        onGestureStart: () => {
            if (!onGestureStart()) {
                return false;
            }
            movedRef.current = null;
            // Nothing is said while a drag is live, so that a drag is spoken once.
            setReleased(null);
            return true;
        },
        onPointerChange: (x, y) => {
            if (!onPointerChange(x, y)) {
                return false;
            }
            if (movedRef.current !== null || x !== xValue || y !== yValue) {
                movedRef.current = { x, y };
            }
            return true;
        },
        onGestureEnd: () => {
            if (movedRef.current !== null) {
                setReleased(movedRef.current);
            }
            onGestureEnd();
        },
        onGestureCancel,
    });

    const values = `${xLabel} ${formatPercent(xValue)}, ${yLabel} ${formatPercent(yValue)}`;
    // A released pair is the values themselves: it is dropped once they differ.
    const spoken = released === null ? '' : values;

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
            {/* The values as they stand, for a screen reader that reads through the pad. */}
            <span className="sr-only">{values}</span>
            {/* One text node, read whole: what the pad's own release says. */}
            <span className="sr-only" aria-live="polite" aria-atomic="true">
                {spoken}
            </span>
        </div>
    );
};

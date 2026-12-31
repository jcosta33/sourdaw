import { type ReactElement } from 'react';

import { type CrustHandleStep } from '../helpers/crustHitMoves';

const KEY_STEPS: Readonly<Record<string, CrustHandleStep>> = {
    ArrowLeft: 'back',
    ArrowDown: 'back',
    ArrowRight: 'forward',
    ArrowUp: 'forward',
    PageDown: 'far-back',
    PageUp: 'far-forward',
    Home: 'start',
    End: 'end',
};

type CrustHitHandleProps = {
    name: string;
    /** What the pointer is told about dragging it. */
    hint: string;
    slider: { range: readonly [number, number]; now: number; text: string };
    point: { x: number; y: number };
    onStep: (step: CrustHandleStep) => void;
};

/** The white point that says where the hit lies, as a slider the arrow keys move. */
export const CrustHitHandle = ({ name, hint, slider, point, onStep }: CrustHitHandleProps): ReactElement => (
    <g
        role="slider"
        tabIndex={0}
        aria-label={name}
        aria-orientation="horizontal"
        aria-valuemin={slider.range[0]}
        aria-valuemax={slider.range[1]}
        aria-valuenow={slider.now}
        aria-valuetext={slider.text}
        className="group outline-hidden"
        onKeyDown={(event) => {
            const step = KEY_STEPS[event.key];
            if (step === undefined || event.metaKey || event.ctrlKey || event.altKey) {
                return;
            }
            event.preventDefault();
            onStep(step);
        }}
    >
        <title>{hint}</title>
        <circle
            cx={point.x}
            cy={point.y}
            r={10}
            className="fill-transparent stroke-transparent group-focus-visible:stroke-ring forced-colors:group-focus-visible:stroke-[Highlight]"
        />
        <circle cx={point.x} cy={point.y} r={4.5} className="fill-text-primary forced-colors:fill-[CanvasText]" />
    </g>
);

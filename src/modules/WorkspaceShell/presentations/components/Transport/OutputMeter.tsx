import { type CSSProperties, type ReactElement, type Ref } from 'react';

import { METER_CLIP_DB, METER_HOT_DB } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { toMeterScaleShare } from '../../helpers/masterLevelPainters';

type ColourStepsStyle = CSSProperties & { '--meter-hot-from': string; '--meter-clip-from': string };

/** Where the colour steps sit: the shared level meter's levels, on the same scale. */
const COLOUR_STEPS: ColourStepsStyle = {
    '--meter-hot-from': `${toMeterScaleShare(METER_HOT_DB) * 100}%`,
    '--meter-clip-from': `${toMeterScaleShare(METER_CLIP_DB) * 100}%`,
};

type MeterScaleProps = {
    ref: Ref<HTMLDivElement>;
    /** The transport bar's meter is the larger one, and is cut into segments. */
    size: 'transport' | 'status';
    className?: string;
};

/** The colours along the whole scale, under a cover over the share the level has not reached. */
const MeterBar = ({ size }: { size: MeterScaleProps['size'] }): ReactElement => (
    <div
        className={cn(
            'relative bg-[linear-gradient(to_right,var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from))]',
            size === 'transport' ? 'h-[3px]' : 'h-0.5'
        )}
    >
        {size === 'transport' ? (
            <div className="absolute inset-0 [background:repeating-linear-gradient(90deg,transparent_0_2px,var(--color-bg-well)_2px_3px)]" />
        ) : null}
        <div
            className="absolute inset-0 bg-(--color-meter-unlit)"
            style={{ clipPath: 'inset(0 0 0 calc(100% - var(--meter-covered, 100%)))' }}
        />
    </div>
);

/** Both bars show the one measured master peak; the covered share arrives as `--meter-covered`. */
export const MeterScale = ({ ref, size, className }: MeterScaleProps): ReactElement => (
    <div
        ref={ref}
        data-testid="output-meter-scale"
        style={COLOUR_STEPS}
        className={cn(
            'daw-recess grid rounded-sm forced-colors:outline-1 forced-colors:outline-[CanvasText]',
            size === 'transport' ? 'gap-0.5 p-[3px]' : 'gap-px p-0.5',
            className
        )}
    >
        <MeterBar size={size} />
        <MeterBar size={size} />
    </div>
);

type OutputMeterProps = {
    scaleRef: Ref<HTMLDivElement>;
    levelRef: Ref<HTMLSpanElement>;
};

export const OutputMeter = ({ scaleRef, levelRef }: OutputMeterProps): ReactElement => (
    <div role="group" aria-label="Output peak level" title="Output peak level" className="grid w-[150px] gap-1">
        <div className="flex justify-between text-[11px] leading-[14px] text-text-tertiary tabular-nums">
            <span>Output</span>
            <span ref={levelRef}>n/a</span>
        </div>
        <MeterScale ref={scaleRef} size="transport" />
    </div>
);

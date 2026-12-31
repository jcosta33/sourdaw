import { type ReactElement, type PointerEvent, useRef } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { Slider, type SliderEntryHandle } from '#/components/ui/slider';

type BipolarSliderProps = ClosedProps<{
    value: number;
    onValueChange: (val: number) => void;
    onValueCommit?: (val: number) => void;
    min: number;
    max: number;
    step?: number;
    defaultValue?: number;
    label?: string;
    /** Render the built-in value readout. Turn off when the caller shows the value itself. */
    showValue?: boolean;
    'aria-label'?: string;
    formatValue?: (val: number) => string;
}>;

// Going to a position and back leaves float noise: -6 returns as -5.999999999999993. Adding 0 turns -0 into 0.
const withoutFloatNoise = (value: number): number => Number(value.toFixed(9)) + 0;

/** The decimal places a step moves in. */
function decimalsOf(step: number): number {
    if (step > 0) {
        return Math.max(0, Math.ceil(-Math.log10(step)));
    }
    return 1;
}

/** The typed-value box of a slider that runs on positions reads and prints the values those positions stand for. */
function domainTypedText({
    step,
    toDomain,
    toPosition,
}: {
    step: number;
    toDomain: (position: number) => number;
    toPosition: (value: number) => number;
}) {
    const decimals = decimalsOf(step);
    return {
        print: (position: number): string => String(Number(toDomain(position).toFixed(decimals))),
        read: (text: string): number | null => {
            // A typographic minus says the same figure. `Number` reads blank text as 0.
            const typed = text.trim().replace('\u2212', '-');
            if (typed === '' || Number.isNaN(Number(typed))) {
                return null;
            }
            return toPosition(Number(typed));
        },
    };
}

export const BipolarSlider = ({
    value,
    onValueChange,
    onValueCommit,
    min,
    max,
    step = 0.1,
    defaultValue = 0,
    label,
    showValue = true,
    'aria-label': ariaLabel,
    formatValue = (v) => v.toFixed(1),
}: BipolarSliderProps): ReactElement => {
    // We visually represent this as a slider from 0-100 where 50 is center (0)
    // assuming min is negative and max is positive and symmetric, or close to it.
    const range = max - min;
    const toPosition = (domain: number): number => (range === 0 ? 50 : ((domain - min) / range) * 100);
    const toDomain = (position: number): number => withoutFloatNoise(min + (position / 100) * range);
    const normalized = toPosition(value);

    // Default position
    const normalizedDefault = toPosition(defaultValue);

    const handleChange = ([position]: number[]): void => {
        if (position !== undefined) {
            onValueChange(toDomain(position));
        }
    };
    const handleCommit = ([position]: number[]): void => {
        if (position !== undefined) {
            onValueCommit?.(toDomain(position));
        }
    };
    const entryRef = useRef<SliderEntryHandle>(null);
    // A modifier click resets to the default as one complete edit.
    const handleResetPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        // A press inside the typed-value box belongs to the text there.
        if ((!event.metaKey && !event.ctrlKey) || event.target instanceof HTMLInputElement) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        // Text still typed would undo the reset when the box is left.
        entryRef.current?.end({ accept: false });
        onValueChange(defaultValue);
        onValueCommit?.(defaultValue);
    };

    return (
        <div className="flex flex-col gap-1 w-full">
            {label ? (
                <Row justify="between" className="px-1">
                    <span className="text-[11px] leading-[15px] text-muted-foreground">{label}</span>
                    {showValue ? (
                        <span className="text-[11px] leading-[15px] font-mono text-muted-foreground">
                            {formatValue(value)}
                        </span>
                    ) : null}
                </Row>
            ) : null}
            <Row
                className="relative h-6 px-1 pt-2 pb-1"
                data-reset-area=""
                onPointerDownCapture={handleResetPointerDown}
            >
                {/* Center tick */}
                <div
                    className="absolute top-1 bottom-1 w-[2px] bg-border-active z-0 transform -translate-x-1/2 pointer-events-none"
                    style={{ left: `${normalizedDefault}%` }}
                />

                <Slider
                    entryRef={entryRef}
                    typedText={domainTypedText({ step, toDomain, toPosition })}
                    aria-label={ariaLabel ?? label ?? 'Bipolar value'}
                    value={[normalized]}
                    onValueChange={handleChange}
                    onValueCommit={onValueCommit ? handleCommit : undefined}
                    max={100}
                    step={step > 0 ? (step / range) * 100 : 0.1}
                    className="z-10"
                />
            </Row>
            {!label && showValue ? (
                <Row align="stretch" justify="center">
                    <span className="text-[11px] leading-[13.5px] font-mono text-muted-foreground">
                        {formatValue(value)}
                    </span>
                </Row>
            ) : null}
        </div>
    );
};

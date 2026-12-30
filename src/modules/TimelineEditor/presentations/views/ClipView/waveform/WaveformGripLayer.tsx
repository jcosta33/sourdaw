import { type MouseEvent, type ReactElement } from 'react';

import { type Clip } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import {
    fadeLabels,
    formatBeats,
    GRIP_KINDS,
    type GripKind,
    gripPressReach,
    gripRange,
    gripRect,
    gripValue,
    type GripWarp,
    isFadeGrip,
    spokenPosition,
} from '../../../helpers/waveformGrips';
import { resolveWaveformLayout, type WaveformLayout } from '../../../renderers/waveform/waveformLayout';

import { type GripDrag, type WaveformGripDrag } from './useWaveformGripDrag';
import { type useWaveformSource } from './useWaveformSource';

const GRIP_NAMES: Record<GripKind, string> = {
    start: 'Clip start',
    fadeIn: 'Fade in length',
    fadeOut: 'Fade out length',
    end: 'Clip end',
};
const TIP_GAP = 4;
const TIP_HEIGHT = 17;

type WaveformGripLayerProps = {
    /** The stored clip, or the dragged fade's preview of it. */
    clip: Clip;
    grips: WaveformGripDrag;
    beatWidth: number;
    height: number;
    formatPosition: (beat: number) => string;
    endLimit: number | null;
    warp: GripWarp;
    onContextMenu: (event: MouseEvent<HTMLElement>) => void;
};

/** Where one grip is placed from: only a dragged edge's own grip leaves the clip before release. */
const placedClip = (kind: GripKind, clip: Clip, drag: GripDrag | null): Clip => {
    if (drag?.kind !== kind) {
        return clip;
    }
    if (drag.kind === 'start') {
        return { ...clip, startBeat: drag.value };
    }
    if (drag.kind === 'end') {
        return { ...clip, endBeat: drag.value };
    }
    return clip;
};

const describeValue = (kind: GripKind, value: number, formatPosition: (beat: number) => string): string => {
    if (isFadeGrip(kind)) {
        return formatBeats(value);
    }
    return spokenPosition(formatPosition(value));
};

type GripProps = WaveformGripLayerProps & { kind: GripKind; layout: WaveformLayout };

const Grip = (props: GripProps): ReactElement => {
    const { kind, clip, grips, beatWidth, layout, formatPosition, endLimit, warp, onContextMenu } = props;
    const shown = placedClip(kind, clip, grips.drag);
    const rect = gripRect(kind, { clip: shown, beatWidth, layout });
    const reach = gripPressReach(rect, warp, beatWidth);
    const range = gripRange(kind, clip, endLimit);
    const value = gripValue(kind, shown);

    return (
        <div
            role="slider"
            tabIndex={0}
            data-grip={kind}
            aria-label={GRIP_NAMES[kind]}
            aria-orientation="horizontal"
            aria-valuemin={range.min}
            aria-valuemax={range.max}
            aria-valuenow={value}
            aria-valuetext={describeValue(kind, value, formatPosition)}
            className="group pointer-events-auto absolute cursor-ew-resize touch-none outline-none"
            style={{
                left: rect.left - reach,
                top: rect.top - reach,
                width: rect.width + reach * 2,
                height: rect.height + reach * 2,
            }}
            onPointerDown={(event) => grips.handlePointerDown(event, layout)}
            onPointerMove={grips.handlePointerMove}
            onPointerUp={grips.handlePointerUp}
            onPointerCancel={grips.cancelPointer}
            onLostPointerCapture={grips.cancelPointer}
            onBlur={() => grips.handleBlur(kind)}
            onKeyDown={(event) => grips.handleKeyDown(kind, event)}
            onContextMenu={onContextMenu}
        >
            <div
                aria-hidden="true"
                className={cn(
                    'absolute bg-[var(--color-piano-roll-ink)] outline-1 outline-[var(--color-piano-roll-row)]',
                    'group-focus-visible:outline-offset-1 group-focus-visible:outline-ring',
                    'forced-colors:bg-[CanvasText] forced-colors:outline-none',
                    'forced-colors:group-focus-visible:outline-solid'
                )}
                style={{ left: reach, top: reach, width: rect.width, height: rect.height }}
            />
        </div>
    );
};

type DragReadoutProps = WaveformGripLayerProps & {
    layout: WaveformLayout;
    labelled: readonly GripKind[];
};

const DragReadout = (props: DragReadoutProps): ReactElement | null => {
    const { clip, grips, beatWidth, height, layout, formatPosition, labelled } = props;
    const drag = grips.drag;
    // A fade's label already says what its tip would.
    if (!drag?.moved || labelled.includes(drag.kind)) {
        return null;
    }
    const rect = gripRect(drag.kind, { clip: placedClip(drag.kind, clip, drag), beatWidth, layout });
    let tipTop = rect.top + rect.height + TIP_GAP;
    let text = formatBeats(drag.value);
    if (!isFadeGrip(drag.kind)) {
        tipTop = rect.top - TIP_GAP - TIP_HEIGHT;
        text = formatPosition(drag.value);
    }
    let lineLeft = drag.value * beatWidth;
    if (drag.kind === 'end') {
        lineLeft -= 1;
    }

    return (
        <>
            {isFadeGrip(drag.kind) ? null : (
                <div
                    data-testid="waveform-edge-line"
                    className="absolute top-0 w-px bg-[var(--color-piano-roll-ink)]"
                    style={{ left: lineLeft, height }}
                />
            )}
            <div
                data-testid="waveform-grip-tip"
                className="daw-floating-surface absolute -translate-x-1/2 whitespace-nowrap rounded-[5px] px-[7px] text-[11px] leading-[15px] text-text-primary"
                style={{ left: rect.left + rect.width / 2, top: tipTop }}
            >
                {text}
            </div>
        </>
    );
};

type WaveformGripLayerInput = Pick<
    WaveformGripLayerProps,
    'grips' | 'beatWidth' | 'height' | 'warp' | 'onContextMenu'
> & {
    source: ReturnType<typeof useWaveformSource>;
};

export const WaveformGripLayer = (input: WaveformGripLayerInput): ReactElement | null => {
    const { source, grips, beatWidth, height } = input;
    const clip = grips.shownClip;
    // No grips for a missing clip or for one without audio.
    if (!clip || !source.buffer || !(height > 0)) {
        return null;
    }
    const { formatPosition, endLimit } = source;
    const props: WaveformGripLayerProps = { ...input, clip, formatPosition, endLimit };
    const layout = resolveWaveformLayout(height);
    const labels = fadeLabels({ clip, beatWidth, layout });
    const squareTop = gripRect('fadeIn', { clip, beatWidth, layout }).top;

    return (
        <>
            {labels.map((label) => (
                <span
                    key={label.kind}
                    aria-hidden="true"
                    className="absolute whitespace-nowrap bg-[var(--color-piano-roll-row)] px-0.5 text-[11px] leading-[14px] text-[var(--color-piano-roll-ink)]"
                    style={{ left: label.left, top: squareTop - 3.5 }}
                >
                    {label.text}
                </span>
            ))}
            {GRIP_KINDS.map((kind) => (
                <Grip key={kind} {...props} kind={kind} layout={layout} />
            ))}
            <DragReadout {...props} layout={layout} labelled={labels.map((label) => label.kind)} />
        </>
    );
};

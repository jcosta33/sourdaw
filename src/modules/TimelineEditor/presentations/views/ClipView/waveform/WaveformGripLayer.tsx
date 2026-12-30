import { type MouseEvent, type ReactElement } from 'react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { type Clip } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import {
    fadeLabels,
    formatBeats,
    GRIP_KINDS,
    GRIP_REACH,
    type GripKind,
    gripRect,
    gripValue,
    isFadeGrip,
    spokenPosition,
} from '../../../helpers/waveformGrips';
import { resolveWaveformLayout, type WaveformLayout } from '../../../renderers/waveform/waveformLayout';

import { type GripDrag, readGripRange, type WaveformGripDrag } from './useWaveformGripDrag';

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
    onContextMenu: (event: MouseEvent<HTMLElement>) => void;
};

/** The clip with the dragged edge where the pointer has it, for placing that edge's grip. */
const placedClip = (clip: Clip, drag: GripDrag | null): Clip => {
    if (drag?.kind === 'start') {
        return { ...clip, startBeat: drag.value };
    }
    if (drag?.kind === 'end') {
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
    const { kind, clip, grips, beatWidth, layout, formatPosition, onContextMenu } = props;
    const shown = placedClip(clip, grips.drag);
    const rect = gripRect(kind, { clip: shown, beatWidth, layout });
    const range = readGripRange(kind, clip);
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
            className={cn(
                'pointer-events-auto absolute cursor-ew-resize touch-none rounded-[2px]',
                FOCUS_ROW_CLASS_NAME,
                'outline-hidden focus-visible:outline-solid'
            )}
            style={{
                left: rect.left - GRIP_REACH,
                top: rect.top - GRIP_REACH,
                width: rect.width + GRIP_REACH * 2,
                height: rect.height + GRIP_REACH * 2,
            }}
            onPointerDown={(event) => grips.handlePointerDown(event, layout)}
            onPointerMove={grips.handlePointerMove}
            onPointerUp={grips.handlePointerUp}
            onPointerCancel={grips.cancel}
            onLostPointerCapture={grips.cancel}
            onBlur={grips.cancel}
            onKeyDown={(event) => grips.handleKeyDown(kind, event)}
            onContextMenu={onContextMenu}
        >
            <div
                aria-hidden="true"
                className="absolute bg-[var(--color-piano-roll-ink)] outline-1 outline-[var(--color-piano-roll-row)] forced-colors:bg-[CanvasText]"
                style={{ left: GRIP_REACH, top: GRIP_REACH, width: rect.width, height: rect.height }}
            />
        </div>
    );
};

const DragReadout = (props: WaveformGripLayerProps & { layout: WaveformLayout }): ReactElement | null => {
    const { clip, grips, beatWidth, height, layout, formatPosition } = props;
    const drag = grips.drag;
    if (!drag?.moved) {
        return null;
    }
    const rect = gripRect(drag.kind, { clip: placedClip(clip, drag), beatWidth, layout });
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

type WaveformGripLayerInput = Omit<WaveformGripLayerProps, 'clip'> & {
    /** Null for a missing clip and for one without audio. */
    clip: Clip | null;
};

export const WaveformGripLayer = (input: WaveformGripLayerInput): ReactElement | null => {
    const { clip, beatWidth, height } = input;
    if (!clip || !(height > 0)) {
        return null;
    }
    const props: WaveformGripLayerProps = { ...input, clip };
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
            <DragReadout {...props} layout={layout} />
        </>
    );
};

import { type MouseEvent, type ReactElement, useEffect, useEffectEvent, useRef } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { type Clip } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import {
    clipGripOutOfView,
    clipTipBesideWholeLabel,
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
import { BEAT_LAYER_OFFSET } from '../../../renderers/waveform/waveformScene';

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
    /** The width of the view the layer is clipped to. */
    width: number;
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

    const elementRef = useRef<HTMLDivElement>(null);
    const editedByKeyRef = useRef(false);
    // A passive effect, so that the view has already taken the edit's extent and the layer has moved.
    useEffect(() => {
        if (!editedByKeyRef.current) {
            return;
        }
        editedByKeyRef.current = false;
        elementRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [rect.left]);

    return (
        <div
            ref={elementRef}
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
                clipPath: clipGripOutOfView(rect, props.width),
            }}
            onPointerDown={(event) => {
                editedByKeyRef.current = false;
                grips.handlePointerDown(event, layout);
            }}
            onPointerMove={grips.handlePointerMove}
            onPointerUp={grips.handlePointerUp}
            onPointerCancel={grips.cancelPointer}
            onLostPointerCapture={grips.cancelPointer}
            onBlur={() => {
                editedByKeyRef.current = false;
                grips.handleBlur(kind);
            }}
            onKeyDown={(event) => {
                if (grips.handleKeyDown(kind, event)) {
                    editedByKeyRef.current = true;
                }
            }}
            onContextMenu={onContextMenu}
        >
            <div
                aria-hidden="true"
                className={cn(
                    'absolute bg-[var(--color-piano-roll-ink)] outline-1 outline-[var(--color-piano-roll-row)]',
                    'forced-colors:forced-color-adjust-none',
                    'forced-colors:bg-[CanvasText] forced-colors:outline-[Canvas]'
                )}
                style={{ left: reach, top: reach, width: rect.width, height: rect.height }}
            >
                {/* One pixel out, so the focus ring lies outside the halo and leaves it whole. */}
                <div
                    className={cn(
                        'pointer-events-none absolute -inset-px',
                        'group-focus-visible:outline-1 group-focus-visible:outline-ring',
                        'forced-colors:group-focus-visible:outline-[Highlight]'
                    )}
                />
            </div>
        </div>
    );
};

type DragReadoutProps = WaveformGripLayerProps & {
    layout: WaveformLayout;
    labels: ReturnType<typeof fadeLabels>;
};

const DragReadout = (props: DragReadoutProps): ReactElement | null => {
    const { clip, grips, beatWidth, width, height, layout, formatPosition, labels } = props;
    const drag = grips.drag;
    if (!drag?.moved) {
        return null;
    }
    // A fade's label already says what its tip would, as long as all of it is in view.
    const label = labels.find(({ kind }) => kind === drag.kind);
    let clipPath: string | undefined;
    if (label) {
        clipPath = clipTipBesideWholeLabel(label, width);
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
    // Beside the grip rather than centred on it, so the grip stays uncovered.
    let tipLeft = rect.left + rect.width + TIP_GAP;
    if (drag.tipSide === 'left') {
        tipLeft = rect.left - TIP_GAP;
    }
    const tip = (
        <div
            data-testid="waveform-grip-tip"
            className="daw-floating-surface shrink-0 whitespace-nowrap rounded-[5px] px-[7px] text-[11px] leading-[15px] text-text-primary"
        >
            {text}
        </div>
    );

    return (
        <>
            {isFadeGrip(drag.kind) ? null : (
                <div
                    data-testid="waveform-edge-line"
                    className={cn(
                        'absolute top-0 w-px bg-[var(--color-piano-roll-ink)]',
                        'forced-colors:forced-color-adjust-none forced-colors:bg-[CanvasText]'
                    )}
                    style={{ left: lineLeft, height }}
                />
            )}
            {/* A row as wide as the view. The room before the tip gives way, so the tip never leaves the row. */}
            <div
                data-testid="waveform-grip-tip-row"
                className="absolute flex"
                style={{ left: BEAT_LAYER_OFFSET, top: tipTop, width, clipPath }}
            >
                <div
                    data-testid="waveform-grip-tip-room"
                    className="flex justify-end"
                    style={{ flexBasis: `calc(${tipLeft}px - ${BEAT_LAYER_OFFSET})` }}
                >
                    {drag.tipSide === 'left' ? tip : null}
                </div>
                {drag.tipSide === 'right' ? tip : null}
            </div>
        </>
    );
};

/** Ends the drag when the grips are taken away: nothing would be left to hear its release. */
const EndDragWithGrips = ({ end }: { end: () => void }): null => {
    const endOnUnmount = useEffectEvent(end);
    useEffect(() => () => endOnUnmount(), []);
    return null;
};

type WaveformGripLayerInput = Pick<
    WaveformGripLayerProps,
    'grips' | 'beatWidth' | 'width' | 'height' | 'warp' | 'onContextMenu'
> & {
    source: ReturnType<typeof useWaveformSource>;
};

export const WaveformGripLayer = (input: WaveformGripLayerInput): ReactElement | null => {
    const { source, grips, beatWidth, height } = input;
    const fontRevision = useFontRevision();
    const clip = grips.shownClip;
    // No grips for a missing clip or for one without audio.
    if (!clip || !source.buffer || !(height > 0)) {
        return null;
    }
    const { formatPosition, endLimit } = source;
    const props: WaveformGripLayerProps = { ...input, clip, formatPosition, endLimit };
    const layout = resolveWaveformLayout(height);
    const labels = fadeLabels({ clip, beatWidth, layout }, fontRevision);

    return (
        <>
            {labels.map((label) => (
                <span
                    key={label.kind}
                    aria-hidden="true"
                    className={cn(
                        'absolute whitespace-nowrap bg-[var(--color-piano-roll-row)] px-0.5 text-[11px] leading-[14px] text-[var(--color-piano-roll-ink)]',
                        label.kind === 'fadeOut' && '-translate-x-full'
                    )}
                    style={{ left: label.anchor, top: gripRect(label.kind, { clip, beatWidth, layout }).top - 3.5 }}
                >
                    {label.text}
                </span>
            ))}
            {GRIP_KINDS.map((kind) => (
                <Grip key={kind} {...props} kind={kind} layout={layout} />
            ))}
            <DragReadout {...props} layout={layout} labels={labels} />
            <EndDragWithGrips end={grips.end} />
        </>
    );
};

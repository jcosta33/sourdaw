/**
 * ADSR Envelope — Canvas2D amplitude envelope visualization.
 *
 * Draws the attack/decay/sustain/release shape with interactive
 * breakpoints and a filled gradient area. Updates in real-time
 * as knob values change.
 */
import { type ReactElement, useRef, useEffect, useLayoutEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';
import { resolveToken } from '#/utils/UI/resolveToken';

import { visualizerFont, visualizerLabelColor } from './visualizerText';

type ADSREnvelopeProps = {
    attack: number; // seconds (0–2)
    decay: number; // seconds (0–2)
    sustain: number; // level (0–1)
    release: number; // seconds (0–5)
    /** Accent color token or hex */
    color?: string;
    width?: number;
    height?: number;
    onParamChange?: (paramId: string, value: number) => void;
    onGestureStart?: (paramId: BreakpointId) => boolean;
    onGestureCommit?: (paramId: BreakpointId, value: number) => void;
    onGestureCancel?: (paramId: BreakpointId) => void;
};

type BreakpointId = 'attack' | 'decay' | 'sustain' | 'release';

type ReleaseDrag = { startClientX: number; startValue: number; secondsPerPixel: number };

/** The least distance between the centres of two phase letters, so a very short phase keeps both. */
const PHASE_LABEL_SPACING = 9;
const PHASE_LABEL_HALF_WIDTH = 4;
const PHASE_LABEL_CAP_HEIGHT = 8;

type PhaseLabel = { name: string; centre: number };

/**
 * Places each letter at its phase's centre, then moves it only as far as needed to stay at or after
 * `firstMin`, apart from its neighbours and at or before `lastMax`.
 */
function placePhaseLabels(
    labels: PhaseLabel[],
    { firstMin, lastMax }: { firstMin: number; lastMax: number }
): { name: string; x: number }[] {
    let previousX = firstMin - PHASE_LABEL_SPACING;
    return labels.map(({ name, centre }, index) => {
        previousX = Math.max(centre, previousX + PHASE_LABEL_SPACING);
        const roomForTheRest = (labels.length - 1 - index) * PHASE_LABEL_SPACING;
        return { name, x: Math.min(previousX, lastMax - roomForTheRest) };
    });
}

/** The sustain figure's baseline: over its dot, or under it near the top edge, and clear of the phase letters. */
function sustainLabelY(sustainY: number, height: number): number {
    const above = sustainY - 8;
    const baseline = above < 9 ? sustainY + 16 : above;
    return Math.min(baseline, height - 25);
}

type EnvelopeGesture = {
    pointerId: number;
    canvas: HTMLCanvasElement;
    breakpoint: BreakpointId;
    releaseDrag?: ReleaseDrag;
    lastValue?: number;
    change: NonNullable<ADSREnvelopeProps['onParamChange']>;
    commit: ADSREnvelopeProps['onGestureCommit'];
    cancel: ADSREnvelopeProps['onGestureCancel'];
};

function finishGesture(gestureRef: { current: EnvelopeGesture | null }, commit: boolean): void {
    const gesture = gestureRef.current;
    if (!gesture) {
        return;
    }
    // Releasing capture can synchronously report its loss. Retire first.
    gestureRef.current = null;
    const { canvas, pointerId, breakpoint } = gesture;
    try {
        if (!canvas.hasPointerCapture || canvas.hasPointerCapture(pointerId)) {
            canvas.releasePointerCapture(pointerId);
        }
    } catch {
        // An invalidated pointer cannot complete the edit, but its owner still needs cancellation.
        commit = false;
    }
    canvas.style.cursor = 'grab';
    if (commit && gesture.lastValue !== undefined && gesture.commit) {
        gesture.commit(breakpoint, gesture.lastValue);
    } else {
        gesture.cancel?.(breakpoint);
    }
}

export const ADSREnvelope = ({
    attack,
    decay,
    sustain,
    release,
    color,
    width = 200,
    height = 80,
    onParamChange,
    onGestureStart,
    onGestureCommit,
    onGestureCancel,
}: ClosedProps<ADSREnvelopeProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const gestureRef = useRef<EnvelopeGesture | null>(null);
    const isInteractive = !!onParamChange;
    const fontRevision = useFontRevision();
    const themeRevision = useThemeRevision();

    // Store computed breakpoint positions for hit testing
    const breakpointsRef = useRef<{ id: BreakpointId; x: number; y: number }[]>([]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        breakpointsRef.current = [];
        if (![attack, decay, sustain, release, width, height].every(Number.isFinite) || width <= 12 || height <= 14) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        ctx.scale(dpr, dpr);

        const pad = 6;
        const plotW = width - pad * 2;
        const plotH = height - pad * 2;

        ctx.clearRect(0, 0, width, height);

        // Background
        ctx.fillStyle = resolveToken('--color-bg-tray', '#0a0a0a');
        ctx.beginPath();
        ctx.roundRect(0, 0, width, height, 4);
        ctx.fill();

        // Normalize time segments to fit the plot width
        const totalTime = Math.max(0.01, attack + decay + 0.4 + release); // 0.4 = sustain hold
        const sustainHold = 0.4;
        const aX = pad + (attack / totalTime) * plotW;
        const dX = aX + (decay / totalTime) * plotW;
        const sX = dX + (sustainHold / totalTime) * plotW;
        const rX = sX + (release / totalTime) * plotW;

        const topY = pad + 2;
        const bottomY = pad + plotH;
        const sustainY = bottomY - sustain * (plotH - 4);

        const rawColor = color ?? resolveToken('--color-accent-teal', '#4CB8B8');
        // Resolve CSS variable references (e.g. 'var(--color-accent-mint)') to hex for canvas
        const accent = rawColor.startsWith('var(') ? resolveToken(rawColor.slice(4, -1), '#4CB8B8') : rawColor;

        // Store breakpoint positions for hit testing
        breakpointsRef.current = [
            { id: 'attack', x: aX, y: topY },
            { id: 'decay', x: dX, y: sustainY },
            { id: 'sustain', x: sX, y: sustainY },
            { id: 'release', x: rX, y: bottomY },
        ];

        // Grid lines
        ctx.strokeStyle = 'rgba(255,255,255,0.05)';
        ctx.lineWidth = 0.5;
        for (let index = 0; index <= 4; index++) {
            const y = pad + (plotH / 4) * index;
            ctx.beginPath();
            ctx.moveTo(pad, y);
            ctx.lineTo(width - pad, y);
            ctx.stroke();
        }

        // Envelope fill
        ctx.beginPath();
        ctx.moveTo(pad, bottomY);
        ctx.lineTo(aX, topY); // Attack
        ctx.lineTo(dX, sustainY); // Decay
        ctx.lineTo(sX, sustainY); // Sustain hold
        ctx.lineTo(rX, bottomY); // Release
        ctx.lineTo(pad, bottomY);
        ctx.closePath();

        const gradient = ctx.createLinearGradient(0, topY, 0, bottomY);
        gradient.addColorStop(0, `${accent}25`);
        gradient.addColorStop(1, `${accent}05`);
        ctx.fillStyle = gradient;
        ctx.fill();

        // Envelope line
        ctx.beginPath();
        ctx.moveTo(pad, bottomY);
        ctx.lineTo(aX, topY);
        ctx.lineTo(dX, sustainY);
        ctx.lineTo(sX, sustainY);
        ctx.lineTo(rX, bottomY);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.stroke();

        // Breakpoint dots
        const dots = [
            { x: pad, y: bottomY },
            { x: aX, y: topY },
            { x: dX, y: sustainY },
            { x: sX, y: sustainY },
            { x: rX, y: bottomY },
        ];
        const dotRadius = isInteractive ? 6 : 3;
        const innerRadius = isInteractive ? 3 : 1.5;
        for (const dot of dots) {
            ctx.beginPath();
            ctx.arc(dot.x, dot.y, dotRadius, 0, Math.PI * 2);
            ctx.fillStyle = accent;
            ctx.fill();
            if (isInteractive) {
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 1;
                ctx.stroke();
            }
            ctx.beginPath();
            ctx.arc(dot.x, dot.y, innerRadius, 0, Math.PI * 2);
            ctx.fillStyle = '#000';
            ctx.fill();
        }

        // Phase labels
        ctx.fillStyle = visualizerLabelColor();
        ctx.font = visualizerFont('sans');
        ctx.textAlign = 'center';

        // Above the row of dots along the foot.
        const labelY = height - 14;
        const phases = [
            { name: 'A', centre: (pad + aX) / 2 },
            { name: 'D', centre: (aX + dX) / 2 },
            { name: 'S', centre: (dX + sX) / 2 },
            { name: 'R', centre: (sX + rX) / 2 },
        ];
        // "A" stays right of where the attack line passes its top, plus half the 2px line and a 1px gap.
        const riseToLetterTop = (bottomY - (labelY - PHASE_LABEL_CAP_HEIGHT)) / (bottomY - topY);
        const attackLineX = pad + (aX - pad) * riseToLetterTop;
        const placed = placePhaseLabels(phases, {
            firstMin: attackLineX + PHASE_LABEL_HALF_WIDTH + 2,
            lastMax: width - PHASE_LABEL_HALF_WIDTH,
        });
        for (const label of placed) {
            ctx.fillText(label.name, label.x, labelY);
        }

        // Sustain level label
        ctx.font = visualizerFont('mono');
        ctx.textAlign = 'right';
        ctx.fillText(`${(sustain * 100).toFixed(0)}%`, width - pad, sustainLabelY(sustainY, height));

        // "Drag to adjust" hint
        if (isInteractive && !gestureRef.current) {
            ctx.font = visualizerFont('sans');
            ctx.textAlign = 'center';
            ctx.fillText('Drag to adjust', width / 2, pad + 10);
        }
    }, [attack, decay, sustain, release, color, width, height, isInteractive, fontRevision, themeRevision]);

    useLayoutEffect(() => {
        const cancel = (): void => finishGesture(gestureRef, false);
        const visibilityChanged = (): void => {
            if (document.visibilityState === 'hidden') {
                cancel();
            }
        };
        window.addEventListener('blur', cancel);
        document.addEventListener('visibilitychange', visibilityChanged);
        return () => {
            window.removeEventListener('blur', cancel);
            document.removeEventListener('visibilitychange', visibilityChanged);
            cancel();
        };
    }, []);

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (
            !onParamChange ||
            gestureRef.current ||
            event.button !== 0 ||
            !Number.isFinite(width) ||
            !Number.isFinite(height) ||
            width <= 12 ||
            height <= 14
        ) {
            return;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;

        // Find closest breakpoint within hit radius
        const hitRadius = 16;
        let closest: BreakpointId | null = null;
        let closestDist = Infinity;
        for (const bp of breakpointsRef.current) {
            const dx = mx - bp.x;
            const dy = my - bp.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < hitRadius && dist < closestDist) {
                closestDist = dist;
                closest = bp.id;
            }
        }

        if (!closest) {
            return;
        }
        let releaseDrag: ReleaseDrag | undefined;
        if (closest === 'release') {
            const secondsPerPixel = Math.max(0.01, attack + decay + 0.4 + release) / (width - 12);
            if (
                !Number.isFinite(event.clientX) ||
                !Number.isFinite(release) ||
                !Number.isFinite(secondsPerPixel) ||
                secondsPerPixel <= 0
            ) {
                return;
            }
            releaseDrag = { startClientX: event.clientX, startValue: release, secondsPerPixel };
        }
        const gesture: EnvelopeGesture = {
            pointerId: event.pointerId,
            canvas,
            breakpoint: closest,
            releaseDrag,
            change: onParamChange,
            commit: onGestureCommit,
            cancel: onGestureCancel,
        };
        // Stage admission and pointer capture can synchronously reenter browser callbacks.
        gestureRef.current = gesture;
        if (onGestureStart && !onGestureStart(closest)) {
            finishGesture(gestureRef, false);
            return;
        }
        if (gestureRef.current !== gesture) {
            return;
        }
        try {
            canvas.setPointerCapture(event.pointerId);
        } catch {
            finishGesture(gestureRef, false);
            return;
        }
        if (gestureRef.current === gesture) {
            canvas.style.cursor = 'grabbing';
        }
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const gesture = gestureRef.current;
        if (!gesture || gesture.pointerId !== event.pointerId) {
            return;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const pad = 6;
        const plotW = width - pad * 2;
        const plotH = height - pad * 2;
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        if (
            ![mx, my, plotW, plotH, attack, decay, sustain, release].every(Number.isFinite) ||
            plotW <= 0 ||
            plotH <= 2
        ) {
            finishGesture(gestureRef, false);
            return;
        }
        const change = (id: BreakpointId, value: number): void => {
            gesture.lastValue = value;
            gesture.change(id, value);
        };
        const bp = gesture.breakpoint;

        if (bp === 'sustain') {
            // Vertical drag only -> sustain level (0-1)
            const bottomY = pad + plotH;
            const topY = pad + 2;
            const ratio = 1 - (my - topY) / (bottomY - topY);
            const clamped = Math.max(0, Math.min(1, ratio));
            change('sustain', clamped);
        } else if (bp === 'release') {
            if (!gesture.releaseDrag) {
                finishGesture(gestureRef, false);
                return;
            }
            const { startClientX, startValue, secondsPerPixel } = gesture.releaseDrag;
            const value = startValue + (event.clientX - startClientX) * secondsPerPixel;
            change('release', Math.max(0.001, Math.min(5, value)));
        } else {
            // Horizontal drag -> time parameter
            const xRatio = Math.max(0, Math.min(1, (mx - pad) / plotW));
            const totalTime = Math.max(0.01, attack + decay + 0.4 + release);
            const mappedTime = xRatio * totalTime;

            if (bp === 'attack') {
                const val = Math.max(0.001, Math.min(2, mappedTime));
                change('attack', val);
            } else if (bp === 'decay') {
                const val = Math.max(0.001, Math.min(2, mappedTime - attack));
                change('decay', Math.max(0.001, val));
            }
        }
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (gestureRef.current?.pointerId !== event.pointerId) {
            return;
        }
        finishGesture(gestureRef, true);
    };

    const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        if (gestureRef.current?.pointerId === event.pointerId) {
            finishGesture(gestureRef, false);
        }
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : undefined }}
            className="rounded border border-border/30"
            aria-label="ADSR envelope shape"
            role="img"
            onPointerDown={isInteractive ? handlePointerDown : undefined}
            onPointerMove={isInteractive ? handlePointerMove : undefined}
            onPointerUp={isInteractive ? handlePointerUp : undefined}
            onPointerCancel={isInteractive ? handlePointerCancel : undefined}
            onLostPointerCapture={isInteractive ? handlePointerCancel : undefined}
        />
    );
};

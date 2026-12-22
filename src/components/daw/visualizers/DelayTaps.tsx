/**
 * Delay Tap Visualization — Canvas2D tap pattern display.
 *
 * Shows the delay feedback pattern as descending echo taps.
 * Each tap is a vertical bar whose height represents amplitude,
 * spaced by the delay time and decaying by the feedback amount.
 * Uses cyan accent (routing/secondary) for consistency.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

type DelayTapsProps = {
    time: number; // ms, delay time
    feedback: number; // 0–0.95, feedback amount
    mix: number; // 0–1, dry/wet
    width?: number;
    height?: number;
    onParamChange?: (paramId: string, value: number) => void;
};

type DragTarget = 'time' | 'feedback';

export const DelayTaps = ({
    time,
    feedback,
    mix,
    width = 200,
    height = 50,
    onParamChange,
}: DelayTapsProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const isDraggingRef = useRef(false);
    const dragTargetRef = useRef<DragTarget | null>(null);
    const isInteractive = !!onParamChange;

    // Store positions for hit testing
    const firstTapXRef = useRef(0);
    const envelopeYRef = useRef(0);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const draw = (): void => {
            const dpr = window.devicePixelRatio || 1;
            canvas.width = width * dpr;
            canvas.height = height * dpr;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            ctx.clearRect(0, 0, width, height);

            const bgTop = resolveToken('--color-bg-well', '#0e0c0b');
            const bgBottom = resolveToken('--color-bg-panelInset', '#070503');
            const accentCyan = resolveToken('--color-accent-cyan', '#7fb8c4');
            const labelColor = resolveToken('--color-text-secondary', '#a3a3a3');
            const gridColor = resolveToken('--color-meter-grid', 'rgba(255, 255, 255, 0.08)');
            const dryBarColor = resolveToken('--color-meter-peakHold', 'rgba(255, 255, 255, 0.4)');

            // Background — recessed well gradient
            const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
            bgGrad.addColorStop(0, bgTop);
            bgGrad.addColorStop(1, bgBottom);
            ctx.fillStyle = bgGrad;
            ctx.beginPath();
            ctx.roundRect(0, 0, width, height, 4);
            ctx.fill();

            const pad = 6;
            const plotW = width - pad * 2;
            const plotH = height - pad * 2;

            // How many taps can we show?
            const maxTaps = Math.min(12, Math.max(2, Math.floor(2000 / time)));
            const totalDuration = time * maxTaps;
            const barWidth = Math.max(2, Math.min(8, (plotW / maxTaps) * 0.4));

            // Draw baseline — subtle dotted
            ctx.strokeStyle = gridColor;
            ctx.lineWidth = 0.5;
            ctx.setLineDash([1, 4]);
            ctx.beginPath();
            ctx.moveTo(pad, pad + plotH);
            ctx.lineTo(pad + plotW, pad + plotH);
            ctx.stroke();
            ctx.setLineDash([]);

            // Dry signal bar
            ctx.fillStyle = dryBarColor;
            const dryBarH = plotH * 0.9;
            ctx.fillRect(pad, pad + plotH - dryBarH, barWidth, dryBarH);

            // "D" label for dry
            ctx.fillStyle = labelColor;
            ctx.font = '6px monospace';
            ctx.textAlign = 'center';
            ctx.fillText('D', pad + barWidth / 2, pad + plotH - dryBarH - 2);

            // Store first tap position for hit testing
            const firstTapTime = time * 1;
            firstTapXRef.current = pad + (firstTapTime / totalDuration) * plotW;
            const firstTapAmplitude = mix;
            envelopeYRef.current = pad + plotH - firstTapAmplitude * plotH;

            // Delay taps
            for (let tap = 1; tap <= maxTaps; tap++) {
                const amplitude = mix * feedback ** (tap - 1);
                if (amplitude < 0.01) {
                    break;
                }

                const tapTime = time * tap;
                const xPos = pad + (tapTime / totalDuration) * plotW;
                const barH = amplitude * plotH;

                // Gradient per tap: brighter at top
                const tapTopAlpha = Math.round(Math.min(1, 0.35 + amplitude * 0.65) * 255)
                    .toString(16)
                    .padStart(2, '0');
                const grad = ctx.createLinearGradient(0, pad + plotH - barH, 0, pad + plotH);
                grad.addColorStop(0, `${accentCyan}${tapTopAlpha}`);
                grad.addColorStop(1, `${accentCyan}33`);
                ctx.fillStyle = grad;
                ctx.fillRect(xPos - barWidth / 2, pad + plotH - barH, barWidth, barH);

                // Top highlight
                const tapHighlightAlpha = Math.round(Math.min(1, 0.5 + amplitude * 0.5) * 255)
                    .toString(16)
                    .padStart(2, '0');
                ctx.fillStyle = `${accentCyan}${tapHighlightAlpha}`;
                ctx.fillRect(xPos - barWidth / 2, pad + plotH - barH, barWidth, 1);
            }

            // Connecting decay envelope line — glow
            ctx.beginPath();
            ctx.moveTo(pad + barWidth, pad + plotH - mix * plotH);
            for (let tap = 1; tap <= maxTaps; tap++) {
                const amplitude = mix * feedback ** (tap - 1);
                if (amplitude < 0.01) {
                    break;
                }
                const tapTime = time * tap;
                const xPos = pad + (tapTime / totalDuration) * plotW;
                const yPos = pad + plotH - amplitude * plotH;
                ctx.lineTo(xPos, yPos);
            }
            ctx.strokeStyle = `${accentCyan}33`;
            ctx.lineWidth = 4;
            ctx.stroke();

            // Connecting decay envelope line — sharp
            ctx.beginPath();
            ctx.moveTo(pad + barWidth, pad + plotH - mix * plotH);
            for (let tap = 1; tap <= maxTaps; tap++) {
                const amplitude = mix * feedback ** (tap - 1);
                if (amplitude < 0.01) {
                    break;
                }
                const tapTime = time * tap;
                const xPos = pad + (tapTime / totalDuration) * plotW;
                const yPos = pad + plotH - amplitude * plotH;
                ctx.lineTo(xPos, yPos);
            }
            ctx.strokeStyle = `${accentCyan}cc`;
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 2]);
            ctx.stroke();
            ctx.setLineDash([]);

            // Time label
            ctx.fillStyle = labelColor;
            ctx.font = '7px monospace';
            ctx.textAlign = 'right';
            ctx.fillText(`${Math.round(time)}ms`, width - pad, height - 2);

            // "drag to adjust" hint
            if (isInteractive && !isDraggingRef.current) {
                ctx.fillStyle = labelColor;
                ctx.font = '7px monospace';
                ctx.textAlign = 'center';
                ctx.fillText('drag to adjust', width / 2, pad + 8);
            }
        };

        draw();

        const observer = new MutationObserver(() => {
            draw();
        });
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style'],
        });

        return () => {
            observer.disconnect();
        };
    }, [time, feedback, mix, width, height, isInteractive]);

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (!onParamChange) {
            return;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;

        // Determine drag target: near first tap X = time, near envelope line = feedback
        const distToTap = Math.abs(mx - firstTapXRef.current);
        const distToEnvelope = Math.abs(my - envelopeYRef.current);

        // Prefer horizontal (time) if closer to the first tap, vertical (feedback) if closer to envelope
        if (distToTap < 20) {
            dragTargetRef.current = 'time';
        } else if (distToEnvelope < 20) {
            dragTargetRef.current = 'feedback';
        } else {
            // Default: pick whichever is closer
            dragTargetRef.current = distToTap < distToEnvelope ? 'time' : 'feedback';
        }

        isDraggingRef.current = true;
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = 'grabbing';
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (!onParamChange || !isDraggingRef.current || !dragTargetRef.current) {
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

        if (dragTargetRef.current === 'time') {
            // Map horizontal position to delay time (1-2000ms)
            const mx = event.clientX - rect.left;
            const xRatio = Math.max(0, Math.min(1, (mx - pad) / plotW));
            const newTime = 1 + xRatio * (2000 - 1);
            onParamChange('delay-time', newTime);
        } else {
            // Map vertical position to feedback (0-0.95)
            const my = event.clientY - rect.top;
            const bottomY = pad + plotH;
            const topY = pad;
            const yRatio = 1 - (my - topY) / (bottomY - topY);
            const newFeedback = Math.max(0, Math.min(0.95, yRatio));
            onParamChange('delay-feedback', newFeedback);
        }
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (!onParamChange) {
            return;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        isDraggingRef.current = false;
        dragTargetRef.current = null;
        canvas.releasePointerCapture(event.pointerId);
        canvas.style.cursor = 'grab';
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : undefined }}
            className="rounded border border-border/30"
            aria-label="Delay tap pattern"
            role="img"
            onPointerDown={isInteractive ? handlePointerDown : undefined}
            onPointerMove={isInteractive ? handlePointerMove : undefined}
            onPointerUp={isInteractive ? handlePointerUp : undefined}
        />
    );
};

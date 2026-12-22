/**
 * LUFS Meter component.
 * Displays momentary, short-term, and integrated loudness on a Canvas2D bar.
 */
import { type ReactElement, useRef, useEffect, useState } from 'react';

import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Stack } from '#/components/layout';
import {
    getAudioSampleRate,
    getMasterStereoAnalysers,
    MomentaryLUFS,
    ShortTermLUFS,
    IntegratedLUFS,
} from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB, R128_TARGET_LUFS } from '#/utils/audioLevelLaw';

import { SCREEN_LABEL_FONT, screenColor } from '../renderers/screenPalette';
import { ScreenFrame } from './ScreenFrame';

type LUFSMeterProps = {
    height?: number;
    width?: number;
    target?: number;
};

/** BS.1770-4 momentary block: 400 ms of programme, the granularity the meters change at. */
const MOMENTARY_BLOCK_SECONDS = 0.4;

/** Loudness at or above this is clipping, whatever the target. */
const CLIP_LUFS = -3;
/** Bottom row reserved for the M / S / I bar captions. */
const LABEL_ROW_PX = 13;
const GRID_STEP_DB = 6;
/** Narrowest gap between two scale labels before the label step widens. */
const MIN_LABEL_GAP_PX = 13;
const SCALE_LABEL_OFFSET_PX = 1;
/** Font size of SCREEN_LABEL_FONT, used as the label's height. */
const SCALE_LABEL_HEIGHT_PX = 11;
/** Width of the bed-coloured patch behind a scale label, wide enough for "-60". */
const SCALE_LABEL_WIDTH_PX = 20;
const BAR_WIDTH_PX = 10;
const MOMENTARY_BAR_X_PX = 2;
const SHORT_TERM_BAR_X_PX = 14;
const INTEGRATED_BAR_X_PX = 26;
const SHORT_TERM_ALPHA = 0.6;
const SEGMENT_PERIOD_PX = 4;

const levelColor = (lufs: number, target: number): string => {
    if (lufs > CLIP_LUFS) {
        return screenColor.meterClip();
    }
    if (lufs > target) {
        return screenColor.meterHot();
    }
    return screenColor.meterSafe();
};

/** Every 6 dB while the grid fits labels; widens to 12 then 24 dB when they would collide. */
const scaleLabelStepDb = (pxPerDb: number): number => {
    if (GRID_STEP_DB * pxPerDb >= MIN_LABEL_GAP_PX) {
        return GRID_STEP_DB;
    }
    if (2 * GRID_STEP_DB * pxPerDb >= MIN_LABEL_GAP_PX) {
        return 2 * GRID_STEP_DB;
    }
    return 4 * GRID_STEP_DB;
};

export const LUFSMeter = ({ height = 160, width = 48, target = R128_TARGET_LUFS }: LUFSMeterProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const momentaryRef = useRef<MomentaryLUFS | null>(null);
    const shortTermRef = useRef(new ShortTermLUFS());
    const integratedRef = useRef(new IntegratedLUFS());
    const [momentary, setMomentary] = useState(-70);
    const [shortTerm, setShortTerm] = useState(-70);
    const [integrated, setIntegrated] = useState(-70);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        // The canvas fills the flex space above the readout row, so its
        // allocated box (not the height prop) is the height to draw at.
        const initialRect = canvas.getBoundingClientRect();
        let drawWidth = initialRect.width > 0 ? Math.floor(initialRect.width) : width;
        let drawHeight = initialRect.height > 0 ? Math.floor(initialRect.height) : height;

        // HiDPI scaling
        const sizeCanvas = (): void => {
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.max(1, Math.round(drawWidth * dpr));
            canvas.height = Math.max(1, Math.round(drawHeight * dpr));
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        sizeCanvas();
        const resizeObserver = new ResizeObserver(([entry]) => {
            if (!entry) {
                return;
            }
            const nextWidth = Math.max(1, Math.floor(entry.contentRect.width));
            const nextHeight = Math.max(1, Math.floor(entry.contentRect.height));
            if (nextWidth === drawWidth && nextHeight === drawHeight) {
                return;
            }
            drawWidth = nextWidth;
            drawHeight = nextHeight;
            sizeCanvas();
        });
        resizeObserver.observe(canvas);

        let rafId = 0;
        let lastStateUpdate = 0;
        const STATE_UPDATE_INTERVAL = 100; // ~10fps for React state
        // The momentary meter persists across redraws: its 400 ms window and
        // K-weighting state span frames, sized once from the engine's rate.
        let momentary = momentaryRef.current;
        if (!momentary) {
            momentary = new MomentaryLUFS(getAudioSampleRate());
            momentaryRef.current = momentary;
        }
        // Reused across frames — reallocated only if the analyser grows.
        let tapData: {
            left: Float32Array<ArrayBuffer>;
            right: Float32Array<ArrayBuffer>;
        } | null = null;

        // The tap offers only its newest fftSize samples per frame while the
        // audio clock moves further between frames, so pushing per frame
        // would feed the meters a fraction of the programme and stretch the
        // 400 ms momentary window over seconds of wall time. Reads accumulate
        // here and whole 400 ms blocks are handed to the meter instead.
        const blockFrames = Math.round(MOMENTARY_BLOCK_SECONDS * getAudioSampleRate());
        let pendingLeft = new Float32Array(0);
        let pendingRight = new Float32Array(0);
        let pendingFrames = 0;

        /** Append one tap read; push a block once 400 ms of programme is held. */
        const pushAccumulatedBlock = (left: Float32Array<ArrayBuffer>, right: Float32Array<ArrayBuffer>): boolean => {
            const frameCount = Math.min(left.length, right.length);
            const needed = pendingFrames + frameCount;
            if (needed > pendingLeft.length) {
                // Mirrors the tap buffers: reallocated only if the analyser grows.
                const grownLeft = new Float32Array(needed);
                grownLeft.set(pendingLeft);
                pendingLeft = grownLeft;
                const grownRight = new Float32Array(needed);
                grownRight.set(pendingRight);
                pendingRight = grownRight;
            }
            pendingLeft.set(left.subarray(0, frameCount), pendingFrames);
            pendingRight.set(right.subarray(0, frameCount), pendingFrames);
            pendingFrames += frameCount;
            if (pendingFrames < blockFrames) {
                return false;
            }
            // A read never carries a whole block — fftSize stays far below
            // 400 ms of samples — so exactly one block can be pending here.
            momentary.push(pendingLeft.subarray(0, blockFrames), pendingRight.subarray(0, blockFrames));
            pendingLeft.copyWithin(0, blockFrames, pendingFrames);
            pendingRight.copyWithin(0, blockFrames, pendingFrames);
            pendingFrames -= blockFrames;
            return true;
        };

        const draw = (): void => {
            const { left: leftAnalyser, right: rightAnalyser } = getMasterStereoAnalysers();
            if (!tapData || tapData.left.length !== leftAnalyser.fftSize) {
                tapData = {
                    left: new Float32Array(leftAnalyser.fftSize),
                    right: new Float32Array(rightAnalyser.fftSize),
                };
            }
            const { left: leftData, right: rightData } = tapData;
            // fftSize, not frequencyBinCount: getFloatTimeDomainData fills up to
            // fftSize samples, so the frequency-bin length would read half the tap.
            leftAnalyser.getFloatTimeDomainData(leftData);
            rightAnalyser.getFloatTimeDomainData(rightData);

            const released = pushAccumulatedBlock(leftData, rightData);
            const mom = momentary.value;
            // The short-term and integrated windows join per whole 400 ms
            // block; a frame that releases none must not re-push the window's
            // previous block.
            if (released) {
                shortTermRef.current.push(momentary.energy);
                integratedRef.current.push(mom);
            }

            const st = shortTermRef.current.value;
            const integ = integratedRef.current.value;

            // Throttle React state updates to ~10fps (only for text/aria readout)
            const now = performance.now();
            if (now - lastStateUpdate > STATE_UPDATE_INTERVAL) {
                setMomentary(mom);
                setShortTerm(st);
                setIntegrated(integ);
                lastStateUpdate = now;
            }

            // Draw
            ctx.clearRect(0, 0, drawWidth, drawHeight);

            const minLUFS = METER_FLOOR_DB;
            const maxLUFS = 0;
            const range = maxLUFS - minLUFS;
            const plotHeight = drawHeight - LABEL_ROW_PX;
            const lufsToY = (lufs: number): number =>
                plotHeight - ((Math.max(minLUFS, Math.min(maxLUFS, lufs)) - minLUFS) / range) * plotHeight;

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            ctx.fillRect(0, 0, drawWidth, drawHeight);

            // Grid every 6 dB at half pixels; scale labels only where they fit.
            const labelStepDb = scaleLabelStepDb(plotHeight / range);
            ctx.strokeStyle = screenColor.grid();
            ctx.lineWidth = 1;
            ctx.setLineDash([]);
            for (let db = maxLUFS; db >= minLUFS; db -= GRID_STEP_DB) {
                const lineY = Math.round(lufsToY(db));
                ctx.beginPath();
                ctx.moveTo(0, lineY + 0.5);
                ctx.lineTo(drawWidth, lineY + 0.5);
                ctx.stroke();
            }

            // Momentary bar
            ctx.globalAlpha = 1;
            ctx.fillStyle = levelColor(mom, target);
            const momY = lufsToY(mom);
            ctx.fillRect(MOMENTARY_BAR_X_PX, momY, BAR_WIDTH_PX, plotHeight - momY);

            // Short-term bar
            ctx.globalAlpha = SHORT_TERM_ALPHA;
            ctx.fillStyle = levelColor(st, target);
            const stY = lufsToY(st);
            ctx.fillRect(SHORT_TERM_BAR_X_PX, stY, BAR_WIDTH_PX, plotHeight - stY);

            // Integrated bar
            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.trace();
            const integY = lufsToY(integ);
            ctx.fillRect(INTEGRATED_BAR_X_PX, integY, BAR_WIDTH_PX, plotHeight - integY);

            // Segment gaps in the bed colour across all bars
            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            for (let sy = 0; sy < plotHeight; sy += SEGMENT_PERIOD_PX) {
                ctx.fillRect(MOMENTARY_BAR_X_PX, sy, BAR_WIDTH_PX, 1);
                ctx.fillRect(SHORT_TERM_BAR_X_PX, sy, BAR_WIDTH_PX, 1);
                ctx.fillRect(INTEGRATED_BAR_X_PX, sy, BAR_WIDTH_PX, 1);
            }

            // Target line after the bars, so it stays visible where a bar passes it
            const targetY = Math.round(lufsToY(target));
            ctx.strokeStyle = screenColor.trace();
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(0, targetY + 0.5);
            ctx.lineTo(drawWidth, targetY + 0.5);
            ctx.stroke();
            ctx.setLineDash([]);

            // Scale labels after the target line so its dashes never cross a label
            ctx.font = SCREEN_LABEL_FONT;
            ctx.textAlign = 'right';
            ctx.textBaseline = 'top';
            const labelX = drawWidth - 2;
            // The patch never reaches left of the integrated bar, so it cannot cut that bar.
            const labelPatchX = Math.max(INTEGRATED_BAR_X_PX + BAR_WIDTH_PX, labelX - SCALE_LABEL_WIDTH_PX);
            const labelPatchWidth = labelX - labelPatchX;
            for (let db = maxLUFS; db >= minLUFS; db -= GRID_STEP_DB) {
                const labelY = Math.round(lufsToY(db)) + SCALE_LABEL_OFFSET_PX;
                const labelFits = labelY + SCALE_LABEL_HEIGHT_PX <= plotHeight;
                if (db % labelStepDb === 0 && labelFits) {
                    // fillText does not clear, so a bed patch hides the target dashes behind the glyphs.
                    ctx.fillStyle = screenColor.bed();
                    ctx.fillRect(labelPatchX, labelY, labelPatchWidth, SCALE_LABEL_HEIGHT_PX);
                    ctx.fillStyle = screenColor.label();
                    ctx.fillText(`${db}`, labelX, labelY);
                }
            }

            // Bar captions in the bottom row
            ctx.font = SCREEN_LABEL_FONT;
            ctx.fillStyle = screenColor.label();
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            const captionY = drawHeight - 1;
            const captionHalfWidth = BAR_WIDTH_PX / 2;
            ctx.fillText('M', MOMENTARY_BAR_X_PX + captionHalfWidth, captionY);
            ctx.fillText('S', SHORT_TERM_BAR_X_PX + captionHalfWidth, captionY);
            ctx.fillText('I', INTEGRATED_BAR_X_PX + captionHalfWidth, captionY);

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => {
            resizeObserver.disconnect();
            cancelAnimationFrame(rafId);
        };
    }, [height, width, target]);

    return (
        <Stack align="center" gap={1} className="h-full">
            <ScreenFrame className="min-h-0 flex-1">
                <canvas
                    ref={canvasRef}
                    width={width}
                    height={height}
                    className="block max-h-full"
                    style={{ width, height }}
                    aria-label={`LUFS: Momentary ${momentary > -70 ? momentary.toFixed(1) : '-∞'}, Short-term ${shortTerm > -70 ? shortTerm.toFixed(1) : '-∞'}, Integrated ${integrated > -70 ? integrated.toFixed(1) : '-∞'}`}
                />
            </ScreenFrame>
            <DawReadoutRow
                className="w-full shrink-0 gap-1"
                label="I"
                labelClassName="text-[11px] uppercase tracking-wider text-muted-foreground"
                value={`${integrated > -70 ? integrated.toFixed(1) : '-∞'} LUFS`}
            />
        </Stack>
    );
};

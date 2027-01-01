/**
 * LUFS Meter component.
 * Displays momentary, short-term, and integrated loudness on a Canvas2D bar.
 */
import { type ReactElement, useRef, useEffect, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { useThemeRevision } from '#/components/useThemeRevision';
import {
    getAudioSampleRate,
    getMasterStereoAnalysers,
    MomentaryLUFS,
    ShortTermLUFS,
    IntegratedLUFS,
} from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB, R128_TARGET_LUFS } from '#/utils/audioLevelLaw';
import { resolveToken } from '#/utils/UI/resolveToken';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, SCREEN_LABEL_SIZE_PX, screenColor, screenLabelFont } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';
import { ScreenReadout } from './ScreenReadout';

type LUFSMeterProps = {
    height?: number;
    width?: number;
    target?: number;
    /** 'below' shows the value alone under the bars; 'beside' puts the bars at full height with "Integrated" beside them. */
    readout?: 'below' | 'beside';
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
/** The scale label's height is its font size. */
const SCALE_LABEL_HEIGHT_PX = SCREEN_LABEL_SIZE_PX;
/** Closest two drawn scale-label centres may sit: one label height plus 1px. */
const SCALE_LABEL_SPACING_PX = SCALE_LABEL_HEIGHT_PX + 1;
/** Right-hand strip for scale labels, wide enough for "-60". */
const SCALE_LABEL_GUTTER_PX = 20;
/** Clear space between the integrated bar and the scale labels, as the level meter leaves. */
const BAR_SCALE_GAP_PX = 4;
const BAR_WIDTH_PX = 10;
const MOMENTARY_BAR_X_PX = 2;
const SHORT_TERM_BAR_X_PX = 14;
const INTEGRATED_BAR_X_PX = 26;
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

/** Centre Y of a scale label on its grid line, kept inside the plot so the label stays whole. */
const scaleLabelCentreY = (lufsToY: (lufs: number) => number, db: number, plotHeight: number): number => {
    const halfLabelHeight = SCALE_LABEL_HEIGHT_PX / 2;
    const lineCentreY = Math.round(lufsToY(db)) + 0.5;
    return Math.min(Math.max(lineCentreY, halfLabelHeight), plotHeight - halfLabelHeight);
};

/** An unlit column behind a bar; the segment gaps cut it into unlit segments. */
const paintUnlitColumn = (ctx: CanvasRenderingContext2D, barX: number, plotHeight: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.grid();
    ctx.fillRect(barX, 0, BAR_WIDTH_PX, plotHeight);
};

export const LUFSMeter = ({
    height = 160,
    width = 48,
    target = R128_TARGET_LUFS,
    readout = 'below',
}: LUFSMeterProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    /** The box the canvas is allocated: it follows the frame, while the canvas pins its own CSS size. */
    const boxRef = useRef<HTMLDivElement>(null);
    const momentaryRef = useRef<MomentaryLUFS | null>(null);
    const shortTermRef = useRef(new ShortTermLUFS());
    const integratedRef = useRef(new IntegratedLUFS());
    const [momentary, setMomentary] = useState(-70);
    const [shortTerm, setShortTerm] = useState(-70);
    const [integrated, setIntegrated] = useState(-70);
    const themeRevision = useThemeRevision();
    /** Short-term bar alpha from `--screen-dim-alpha`: draw() reads this ref, never the token. */
    const shortTermAlphaRef = useRef(0.75);

    // Declared before the main effect so the first frame has the theme's value. It runs on a
    // theme switch only, and the main effect must not rerun then: that would reset the readings.
    useEffect(() => {
        shortTermAlphaRef.current = Number.parseFloat(resolveToken('--screen-dim-alpha', '0.75'));
    }, [themeRevision]);

    useEffect(() => {
        const canvas = canvasRef.current;
        const box = boxRef.current;
        if (!canvas || !box) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        // The box the canvas is allocated (not the height prop) is the size to draw at.
        const initialRect = box.getBoundingClientRect();
        let drawWidth = initialRect.width > 0 ? initialRect.width : width;
        let drawHeight = initialRect.height > 0 ? initialRect.height : height;

        sizeScreenCanvas(canvas, ctx, drawWidth, drawHeight);
        const resizeObserver = new ResizeObserver(([entry]) => {
            if (!entry) {
                return;
            }
            const nextWidth = Math.max(1, entry.contentRect.width);
            const nextHeight = Math.max(1, entry.contentRect.height);
            if (nextWidth === drawWidth && nextHeight === drawHeight) {
                return;
            }
            drawWidth = nextWidth;
            drawHeight = nextHeight;
            sizeScreenCanvas(canvas, ctx, drawWidth, drawHeight);
        });
        resizeObserver.observe(box);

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

        const labelFont = screenLabelFont();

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

            // Lines and labels stop at the gutter, so no grid or target line crosses a scale label.
            const integratedRightX = INTEGRATED_BAR_X_PX + BAR_WIDTH_PX;
            const gutterX = Math.max(integratedRightX + 2, drawWidth - SCREEN_INSET_PX - SCALE_LABEL_GUTTER_PX);

            // Grid every 6 dB at half pixels; scale labels only where they fit.
            const labelStepDb = scaleLabelStepDb(plotHeight / range);
            ctx.strokeStyle = screenColor.grid();
            ctx.lineWidth = 1;
            ctx.setLineDash([]);
            for (let db = maxLUFS; db >= minLUFS; db -= GRID_STEP_DB) {
                const lineY = Math.round(lufsToY(db));
                ctx.beginPath();
                ctx.moveTo(0, lineY + 0.5);
                ctx.lineTo(gutterX, lineY + 0.5);
                ctx.stroke();
            }

            // Scale labels centred on their grid lines, kept inside the plot, painted before the bars.
            ctx.font = labelFont;
            ctx.fillStyle = screenColor.label();
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            const labelX = Math.min(drawWidth, integratedRightX + BAR_SCALE_GAP_PX + SCALE_LABEL_GUTTER_PX);
            // The floor label always shows, so it is placed first and wins over a neighbour above it.
            const floorCentreY = scaleLabelCentreY(lufsToY, minLUFS, plotHeight);
            let previousCentreY: number | null = null;
            for (let db = maxLUFS; db > minLUFS; db -= GRID_STEP_DB) {
                if (db % labelStepDb !== 0) {
                    continue;
                }
                const centreY = scaleLabelCentreY(lufsToY, db, plotHeight);
                const clashesWithPrevious =
                    previousCentreY !== null && centreY - previousCentreY < SCALE_LABEL_SPACING_PX;
                const clashesWithFloor = floorCentreY - centreY < SCALE_LABEL_SPACING_PX;
                if (clashesWithPrevious || clashesWithFloor) {
                    continue;
                }
                ctx.fillText(`${db}`, labelX, centreY);
                previousCentreY = centreY;
            }
            ctx.fillText(`${minLUFS}`, labelX, floorCentreY);

            // Momentary bar
            paintUnlitColumn(ctx, MOMENTARY_BAR_X_PX, plotHeight);
            ctx.globalAlpha = 1;
            ctx.fillStyle = levelColor(mom, target);
            const momY = lufsToY(mom);
            ctx.fillRect(MOMENTARY_BAR_X_PX, momY, BAR_WIDTH_PX, plotHeight - momY);

            // Short-term bar
            paintUnlitColumn(ctx, SHORT_TERM_BAR_X_PX, plotHeight);
            ctx.globalAlpha = shortTermAlphaRef.current;
            ctx.fillStyle = levelColor(st, target);
            const stY = lufsToY(st);
            ctx.fillRect(SHORT_TERM_BAR_X_PX, stY, BAR_WIDTH_PX, plotHeight - stY);

            // Integrated bar
            paintUnlitColumn(ctx, INTEGRATED_BAR_X_PX, plotHeight);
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
            ctx.lineTo(gutterX, targetY + 0.5);
            ctx.stroke();
            ctx.setLineDash([]);

            // Bar captions in the bottom row
            ctx.font = labelFont;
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
    }, [height, width, target, readout]);

    const integratedText = `${integrated > -70 ? integrated.toFixed(1) : '-∞'} LUFS`;
    const meterCanvas = (
        <canvas
            ref={canvasRef}
            width={width}
            height={height}
            className="block max-h-full"
            style={{ width, height }}
            aria-label={`LUFS: Momentary ${momentary > -70 ? momentary.toFixed(1) : '-∞'}, Short-term ${shortTerm > -70 ? shortTerm.toFixed(1) : '-∞'}, Integrated ${integrated > -70 ? integrated.toFixed(1) : '-∞'}`}
        />
    );

    if (readout === 'beside') {
        return (
            <Stack gap={1} className="h-full w-full">
                <ScreenFrame className="h-full w-full">
                    <Row gap={1} className="h-full">
                        <div ref={boxRef} className="h-full min-h-0 shrink-0">
                            {meterCanvas}
                        </div>
                        <div className="max-w-44 min-w-0 flex-1">
                            <ScreenReadout label="Integrated" value={integratedText} />
                        </div>
                    </Row>
                </ScreenFrame>
            </Stack>
        );
    }

    return (
        <Stack align="center" gap={1} className="h-full">
            <ScreenFrame className="h-full">
                <Stack align="center" gap={1} className="h-full">
                    <div ref={boxRef} className="min-h-0 flex-1">
                        {meterCanvas}
                    </div>
                    <ScreenReadout
                        value={
                            <>
                                <span className="sr-only">Integrated </span>
                                {integratedText}
                            </>
                        }
                    />
                </Stack>
            </ScreenFrame>
        </Stack>
    );
};

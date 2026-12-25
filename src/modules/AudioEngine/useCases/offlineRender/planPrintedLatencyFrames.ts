import { MAX_OFFLINE_FRAMES } from '../../repositories/clampRenderFrameCount';
import { getOutputRouteDelayMs } from '../latencyCompensation/compensation/getOutputRouteDelayMs';
import { getPrintedLatencyShift } from '../latencyCompensation/compensation/getPrintedLatencyShift';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { roundRouteDelayToWholeFrames } from '../latencyCompensation/compensation/roundRouteDelayToWholeFrames';

type PlanPrintedLatencyFramesInput = {
    /** The strip whose output the render prints. */
    trackId: string;
    /** The device latencies the render aligns its strips by, latent built-ins resolved. */
    latency: LatencyCompensationInput;
    /** Device types on the strip the render leaves out of its print (`unprintedDeviceTypes`). */
    unprintedDeviceTypes?: readonly string[];
    /** Include the strip's output route delay in the printed shift (defaults to `true`). */
    includeOutputRouteDelay?: boolean;
    sampleRate: number;
    /** Frames the render holds without the shift, already within the renderer's cap. */
    baseFrameCount: number;
    onWarning?: (message: string) => void;
};

/**
 * The frames a render adds so the content of one strip's output that latency compensation pushes past its
 * end is printed, and that many frames cropped from its head put the content
 * back on the timeline.
 *
 * The renderer's cap is the only limit: a shift that does not fit is cut to the
 * room left, and the cut is reported because the last of the content is then
 * missing.
 */
export function planPrintedLatencyFrames({
    trackId,
    latency,
    unprintedDeviceTypes,
    includeOutputRouteDelay,
    sampleRate,
    baseFrameCount,
    onWarning,
}: PlanPrintedLatencyFramesInput): number {
    const baseShiftSeconds = getPrintedLatencyShift(trackId, latency, unprintedDeviceTypes, {
        includeOutputRouteDelay: false,
    });
    const baseFrames = Math.max(0, Math.round(baseShiftSeconds * sampleRate));
    let routeFrames = 0;
    if (includeOutputRouteDelay !== false) {
        routeFrames = roundRouteDelayToWholeFrames(getOutputRouteDelayMs(trackId, latency), sampleRate).frames;
    }
    const wantedFrames = baseFrames + routeFrames;
    const roomFrames = Math.max(0, MAX_OFFLINE_FRAMES - baseFrameCount);
    if (wantedFrames <= roomFrames) {
        return wantedFrames;
    }
    onWarning?.(
        `This render is at the renderer's ${MAX_OFFLINE_FRAMES}-frame cap, so the last ` +
            `${((wantedFrames - roomFrames) / sampleRate).toFixed(3)} s that latency compensation delays ` +
            `past its end is not printed.`
    );
    return roomFrames;
}

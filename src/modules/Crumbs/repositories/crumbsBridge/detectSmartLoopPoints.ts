import { desktopInvoke } from '#/utils/desktopBridge';

import { ensureNative } from './helpers';

import type { LoopPointDetectionResult } from '../../models/CrumbsTypes';

function isFrame(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function readWireFields(value: unknown) {
    if (
        typeof value !== 'object' ||
        value === null ||
        !('start_frame' in value) ||
        !('end_frame' in value) ||
        !('crossfade_length' in value) ||
        !('quality' in value)
    ) {
        throw new Error('Invalid smart loop response');
    }
    return value;
}

function decodeLoopPoints(value: unknown): LoopPointDetectionResult {
    const wire = readWireFields(value);
    const { start_frame: startFrame, end_frame: endFrame, crossfade_length: crossfadeLength, quality } = wire;
    if (
        !isFrame(startFrame) ||
        !isFrame(endFrame) ||
        !isFrame(crossfadeLength) ||
        startFrame >= endFrame ||
        typeof quality !== 'number' ||
        !Number.isFinite(quality)
    ) {
        throw new Error('Invalid smart loop response');
    }
    return { startFrame, endFrame, crossfadeLength, quality };
}

export async function detectSmartLoopPoints(
    instanceId: string,
    sampleId: number
): Promise<LoopPointDetectionResult | null> {
    ensureNative('detect_smart_loop_points');
    const result: unknown = await desktopInvoke('detect_smart_loop_points', { instanceId, sampleId });
    if (result === null) {
        return null;
    }
    return decodeLoopPoints(result);
}

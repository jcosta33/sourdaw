import { desktopInvoke } from '#/utils/desktopBridge';

import { ensureNative } from './helpers';

import type { LoopPointDetectionResult } from '../../models/CrumbsTypes';

function isFrame(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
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
    if (
        typeof result !== 'object' ||
        !('start_frame' in result) ||
        !('end_frame' in result) ||
        !('crossfade_length' in result) ||
        !('quality' in result)
    ) {
        throw new Error('Invalid smart loop response');
    }

    const { start_frame: startFrame, end_frame: endFrame, crossfade_length: crossfadeLength, quality } = result;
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

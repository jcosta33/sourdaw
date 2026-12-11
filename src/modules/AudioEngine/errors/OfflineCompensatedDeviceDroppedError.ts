import { createAppError, type AppError } from '#/infra/errors/createAppError';

export type OfflineCompensatedDeviceDroppedError = AppError<
    'Export',
    {
        failureKind: 'offline-compensated-device-dropped';
        deviceId: string;
        deviceType: string;
        compensatedFrames: number;
    }
>;

type DroppedDeviceInput = {
    deviceId: string;
    deviceType: string;
    deviceName: string;
    trackLabel: string;
    compensatedFrames: number;
    /** What the device's own instance failed with while the render built it. */
    cause: unknown;
};

/**
 * The render aligned every other strip to a device's latency, and the render's
 * own instance of that device then failed to build. The file would not contain
 * the device, so every strip beside it would print early by its latency.
 */
export function createOfflineCompensatedDeviceDroppedError({
    deviceId,
    deviceType,
    deviceName,
    trackLabel,
    compensatedFrames,
    cause,
}: DroppedDeviceInput): OfflineCompensatedDeviceDroppedError {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return createAppError(
        'Export',
        `Track "${trackLabel}" could not render device "${deviceName}" (${deviceType}): ${detail}. The render ` +
            `aligned the other tracks to ${compensatedFrames} frames of its latency, so they would print early ` +
            'without it. No audio was rendered. Restore the device or bypass it to render without it.',
        {
            failureKind: 'offline-compensated-device-dropped',
            deviceId,
            deviceType,
            compensatedFrames,
        },
        cause
    );
}

export function isOfflineCompensatedDeviceDroppedError(error: unknown): error is OfflineCompensatedDeviceDroppedError {
    return (
        error instanceof Error &&
        '_tag' in error &&
        error._tag === 'Export' &&
        'failureKind' in error &&
        error.failureKind === 'offline-compensated-device-dropped'
    );
}

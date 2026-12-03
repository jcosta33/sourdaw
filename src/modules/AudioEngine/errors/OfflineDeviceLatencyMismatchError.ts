import { createAppError, type AppError } from '#/infra/errors/createAppError';

export type OfflineDeviceLatencyMismatchError = AppError<
    'Export',
    {
        failureKind: 'offline-device-latency-mismatch';
        deviceId: string;
        deviceType: string;
        compensatedFrames: number;
        reportedFrames: number;
    }
>;

type MismatchInput = {
    deviceId: string;
    deviceType: string;
    deviceName: string;
    trackLabel: string;
    compensatedFrames: number;
    reportedFrames: number;
};

/**
 * The render compensated a device by one latency and the device's own instance
 * reports another, so every strip beside it would land off by the difference.
 */
export function createOfflineDeviceLatencyMismatchError({
    deviceId,
    deviceType,
    deviceName,
    trackLabel,
    compensatedFrames,
    reportedFrames,
}: MismatchInput): OfflineDeviceLatencyMismatchError {
    return createAppError(
        'Export',
        `Track "${trackLabel}" could not render device "${deviceName}" (${deviceType}): the render aligned the ` +
            `other tracks to ${compensatedFrames} frames of its latency, but the device reports ${reportedFrames}. ` +
            'No audio was rendered.',
        {
            failureKind: 'offline-device-latency-mismatch',
            deviceId,
            deviceType,
            compensatedFrames,
            reportedFrames,
        }
    );
}

export function isOfflineDeviceLatencyMismatchError(error: unknown): error is OfflineDeviceLatencyMismatchError {
    return (
        error instanceof Error &&
        '_tag' in error &&
        error._tag === 'Export' &&
        'failureKind' in error &&
        error.failureKind === 'offline-device-latency-mismatch'
    );
}

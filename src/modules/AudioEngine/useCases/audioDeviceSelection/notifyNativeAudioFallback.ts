import { notifyUser } from '#/utils/Notification/notifyUser';

import { type NativeOutputDeviceFallbackNotice } from '../../models/NativeAudioDeviceSettings';

let lastNotifiedFallbackKey: string | null = null;

/** Notify the user once per distinct active output-device fallback notice. */
export function notifyNativeAudioFallback(notice: NativeOutputDeviceFallbackNotice | null): void {
    if (notice === null) {
        lastNotifiedFallbackKey = null;
        return;
    }

    const key = `${notice.requestedDeviceId}:${notice.grantedDeviceId ?? ''}:${notice.reason}`;
    if (lastNotifiedFallbackKey === key) {
        return;
    }
    lastNotifiedFallbackKey = key;

    const requestedLabel = notice.requestedDeviceName ?? notice.requestedDeviceId;
    const grantedLabel = notice.grantedDeviceName ?? notice.grantedDeviceId ?? 'the system default device';
    const reasonText = notice.reason === 'device-missing' ? 'could not be found' : 'could not be opened';
    notifyUser(
        `Saved audio output "${requestedLabel}" ${reasonText}. Audio is playing on "${grantedLabel}".`,
        'warning'
    );
}

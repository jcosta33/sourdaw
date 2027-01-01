export const TOASTER_PAD_TRACK_ID_PREFIX = 'toaster-pad-track';

export function isToasterPadTrackId(id: string): boolean {
    const prefix = `${TOASTER_PAD_TRACK_ID_PREFIX}-`;
    return id.startsWith(prefix) && /^[0-9a-f]{8}$/.test(id.slice(prefix.length));
}

const PAD_TRACK_PREFIX = 'toaster-pad-track-';

export function createToasterPadTrackId(): string {
    return `${PAD_TRACK_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
}

export function isToasterPadTrackId(id: string): boolean {
    return id.startsWith(PAD_TRACK_PREFIX) && /^[0-9a-f]{8}$/.test(id.slice(PAD_TRACK_PREFIX.length));
}

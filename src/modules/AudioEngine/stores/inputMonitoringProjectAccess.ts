import { type Track } from '#/modules/Arrangement/stores';

/** Committed-project access supplied by the composition root; this port stores no project data. */
export type InputMonitoringProjectAccess = {
    captureRootIdentity: () => string;
    hasTrack: (trackId: string) => boolean;
    readTrack: (trackId: string) => Pick<Track, 'inputMonitoring' | 'inputId' | 'kind' | 'armed'> | null;
    subscribe: (listener: () => void) => () => void;
};

let provider: InputMonitoringProjectAccess | null = null;

/** Store the access the composition root binds, replacing any earlier one. */
export function setInputMonitoringProjectAccess(next: InputMonitoringProjectAccess): void {
    provider = next;
}

/**
 * Reading before registration throws rather than answering "no committed
 * track": that answer would drop the committed-owner veto and lose the
 * committed-change subscription for the rest of the session.
 */
function readProvider(caller: string): InputMonitoringProjectAccess {
    if (provider === null) {
        throw new Error(
            `${caller}: input monitoring project access is not registered; call initInputMonitoringProjectAccess() from #/app/initInputMonitoringProjectAccess (bootstrap does this)`
        );
    }
    return provider;
}

/** Capture the current runtime root identity. */
export function captureInputMonitoringProjectRootIdentity(caller: string): string {
    return readProvider(caller).captureRootIdentity();
}

export function hasCommittedInputMonitoringTrack(trackId: string, caller: string): boolean {
    return readProvider(caller).hasTrack(trackId);
}

/** Read current committed intent, never an optimistic store projection. */
export function readCommittedInputMonitoringTrack(
    trackId: string,
    caller: string
): ReturnType<InputMonitoringProjectAccess['readTrack']> {
    return readProvider(caller).readTrack(trackId);
}

export function subscribeToInputMonitoringProjectChanges(listener: () => void, caller: string): () => void {
    return readProvider(caller).subscribe(listener);
}

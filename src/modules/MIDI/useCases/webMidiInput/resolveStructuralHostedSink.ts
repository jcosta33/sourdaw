import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { type NativeNoteSinkDependencies } from './resolveNativeNoteSink';

import type { Device, Track } from '#/modules/Arrangement/stores';

/**
 * The hosted device the track's live notes go to by the project alone, whether
 * or not a native session carries it right now.
 *
 * A native Stop parks the session and forgets its carried devices, which moves
 * no sink: the same device is the sink again at the next Play. So
 * carried-ness is ignored here, and only a change of the project's own
 * structure (a device added ahead, removed or moved, a track deleted or
 * another one targeted) moves it.
 */
export function resolveStructuralHostedSink(
    instrumentTrack: Track | undefined,
    deps: Pick<NativeNoteSinkDependencies, 'takesCarriedNativeNotes'>,
    targetTrack?: Track
): Device | null {
    return resolveHostedLiveSink(
        instrumentTrack,
        {
            isDeviceCarriedByNativeSession: () => true,
            takesCarriedNativeNotes: deps.takesCarriedNativeNotes,
        },
        targetTrack
    );
}

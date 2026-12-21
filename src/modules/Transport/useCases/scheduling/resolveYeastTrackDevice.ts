import { findMidiTransformDevice } from '#/modules/AudioEngine/useCases';

import type { Device, trackStore } from '#/modules/Arrangement/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

export function resolveYeastTrackDevice(track: SchedulerTrack, override?: Device): Device | undefined {
    return override ?? findMidiTransformDevice(track.devices);
}

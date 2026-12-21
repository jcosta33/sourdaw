import { isBypassedNoteReceiver } from '#/modules/AudioEngine/useCases';

import { resolvePlaybackNoteReceiver } from './resolvePlaybackNoteReceiver';

import type { trackStore } from '#/modules/Arrangement/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

/** The instrument that plays a track's notes now, undefined when it is bypassed or the track has none. */
export function resolvePlaybackReceiverId(devices: SchedulerTrack['devices']): string | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    return isBypassedNoteReceiver(receiver) ? undefined : receiver?.device.id;
}

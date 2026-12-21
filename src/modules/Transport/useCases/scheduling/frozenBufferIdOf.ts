import type { trackStore } from '#/modules/Arrangement/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

/** The buffer a frozen track plays in place of its instrument, undefined when the instrument plays. */
export function frozenBufferIdOf(track: SchedulerTrack): string | undefined {
    return track.freezeState.status === 'frozen' ? track.freezeState.frozenBufferId : undefined;
}

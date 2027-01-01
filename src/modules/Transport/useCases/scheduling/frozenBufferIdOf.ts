import { type Track } from '#/modules/Arrangement/stores';

export function frozenBufferIdOf(track: Track): string | undefined {
    return track.freezeState.status === 'frozen' ? track.freezeState.frozenBufferId : undefined;
}

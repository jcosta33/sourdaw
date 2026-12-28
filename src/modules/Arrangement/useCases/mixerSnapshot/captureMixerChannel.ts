import { type MixerChannelSnapshot } from '../../models/MixerSnapshotTypes';
import { type Track } from '../../models/Track';

export function captureMixerChannel(track: Track): MixerChannelSnapshot {
    return { trackId: track.id, gain: track.gain, pan: track.pan, muted: track.muted, soloed: track.soloed };
}

import { type TrackChannelStrip } from '../../models/AudioEngineState';
import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function getTrackStrip(trackId: string): TrackChannelStrip | undefined {
    return readAudioEngine().getTrackStrip(trackId);
}

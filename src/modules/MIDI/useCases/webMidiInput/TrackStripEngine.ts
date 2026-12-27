import { type readAudioEngine } from '#/modules/AudioEngine/useCases';

/** The slice of the audio engine the live MIDI paths read: the strip a track's devices hang off. */
export type TrackStripEngine = Pick<ReturnType<typeof readAudioEngine>, 'getTrackStrip'>;

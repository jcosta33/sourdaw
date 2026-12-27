import { type AudioDeviceRuntimeSink, setAudioDeviceRuntimeSink } from '../engine/audioDeviceRuntimeSink';

export function configureAudioDeviceRuntimeSink(input: AudioDeviceRuntimeSink): void {
    setAudioDeviceRuntimeSink(input);
}

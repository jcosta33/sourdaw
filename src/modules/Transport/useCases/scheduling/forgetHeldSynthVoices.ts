import { heldSynthVoicesByTrack } from './heldSynthVoiceState';

/** Drop every held synth voice: the voices were stopped, so nothing may write to them again. */
export function forgetHeldSynthVoices(): void {
    heldSynthVoicesByTrack.clear();
}

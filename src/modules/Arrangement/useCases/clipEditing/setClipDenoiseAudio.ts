import { updateClip } from '../../repositories/track/updateClip';
import { type Clip } from '../../stores/trackStore';

type SetClipDenoiseAudioInput = {
    clipId: string;
    audioBufferId: string;
    originalAudioBufferId?: string;
    denoisedAudioBufferId?: string;
};

export function setClipDenoiseAudio(input: SetClipDenoiseAudioInput): boolean {
    return updateClip(input.clipId, (clip) => {
        const next: Clip = { ...clip, audioBufferId: input.audioBufferId };
        if (input.originalAudioBufferId !== undefined) {
            next.originalAudioBufferId = input.originalAudioBufferId;
        } else {
            delete next.originalAudioBufferId;
        }
        if (input.denoisedAudioBufferId !== undefined) {
            next.denoisedAudioBufferId = input.denoisedAudioBufferId;
        } else {
            delete next.denoisedAudioBufferId;
        }
        return next;
    });
}

import { type playAudioBufferPreview } from '#/modules/AudioEngine/useCases';

export type PreviewSchedule = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['schedule']>;

export type LibraryPreview = {
    playingId: string | null;
    gain: number;
    setGain: (gain: number) => void;
    prepareSync: (sourceBpm: number) => PreviewSchedule | null;
    play: (id: string, buffer: AudioBuffer, schedule?: PreviewSchedule) => void;
    playFile: (id: string, file: File, schedule?: PreviewSchedule) => Promise<void>;
    stop: () => void;
};

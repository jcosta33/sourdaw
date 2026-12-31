import { type playAudioBufferPreview } from '#/modules/AudioEngine/useCases';
import { type SampleOutline } from '#/utils/sampleOutline';

export type PreviewSchedule = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['schedule']>;

export type LibraryPreview = {
    playingId: string | null;
    begin: () => {
        signal: AbortSignal;
        isCurrent: () => boolean;
        play: (id: string, buffer: AudioBuffer, schedule?: PreviewSchedule) => void;
        playFile: (id: string, file: File, schedule?: PreviewSchedule) => Promise<void>;
        stop: () => void;
    } | null;
    gain: number;
    setGain: (gain: number) => void;
    prepareSync: (sourceBpm: number) => PreviewSchedule | null;
    stop: () => void;
    /** The shape of the last audio a Library audition played, so it stays drawn after it ends. */
    auditioned: SampleOutline | null;
    /** The seconds into the sounding buffer, or null when nothing is sounding. */
    playheadSeconds: () => number | null;
};

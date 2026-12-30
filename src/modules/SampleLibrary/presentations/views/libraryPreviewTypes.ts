import { type playAudioBufferPreview } from '#/modules/AudioEngine/useCases';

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
    /** The last audio a Library audition played, so its shape stays drawn after it ends. */
    auditioned: { id: string; buffer: AudioBuffer } | null;
    /** The seconds into the sounding buffer, or null when nothing is sounding. */
    playheadSeconds: () => number | null;
};

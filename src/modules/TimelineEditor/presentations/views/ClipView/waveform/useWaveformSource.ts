import { useStore } from '#/infra/store/useStore';
import {
    type Clip,
    type ClipGainEnvelope,
    defaultGainEnvelopeStoreState,
    defaultTrackState,
    gainEnvelopeStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { defaultTransportState, tempoMapStore, type TempoSourceClock, transportStore } from '#/modules/Transport/stores';
import { formatMusicalPosition } from '#/modules/Transport/useCases';

import { useMeterInput } from '../../../hooks/useMeterInput';

const EMPTY_TEMPO_MAP = { changes: [] };
const DEFAULT_WAVE_COLOR = '#5a9673';

type UseWaveformSourceOptions = {
    clipId: string;
    bufferId: string;
    /** Counts buffer replacements: the cache is not a store, so this is what makes the buffer be read again. */
    bufferVersion: number;
};

type WaveformSource = {
    clip: Clip | null;
    color: string;
    envelope: ClipGainEnvelope | undefined;
    buffer: AudioBuffer | null;
    clock: TempoSourceClock;
    formatPosition: (beat: number) => string;
};

const readWaveformBuffer = (bufferId: string, _bufferVersion: number): AudioBuffer | null =>
    getCachedAudioBuffer({ bufferId });

export const useWaveformSource = ({ clipId, bufferId, bufferVersion }: UseWaveformSourceOptions): WaveformSource => {
    // The buffer cache is filled without any notice, so every render has to read it again.
    'use no memo';

    const trackState = useStore(trackStore, defaultTrackState);
    const envelopes = useStore(gainEnvelopeStore, defaultGainEnvelopeStoreState).envelopes;
    const tempo = useStore(transportStore, defaultTransportState).tempo;
    const changes = useStore(tempoMapStore, EMPTY_TEMPO_MAP).changes;
    const meter = useMeterInput();

    const track = trackState.tracks.find((entry) => entry.clips.some((candidate) => candidate.id === clipId));
    const clip = track?.clips.find((candidate) => candidate.id === clipId) ?? null;

    return {
        clip,
        color: clip?.color || track?.color || DEFAULT_WAVE_COLOR,
        envelope: envelopes[clipId],
        buffer: readWaveformBuffer(bufferId, bufferVersion),
        clock: { tempo, changes },
        formatPosition: (beat) => formatMusicalPosition({ ...meter, beat }),
    };
};

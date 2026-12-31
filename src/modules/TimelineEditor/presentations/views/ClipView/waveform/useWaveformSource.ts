import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import {
    type Clip,
    type ClipGainEnvelope,
    defaultGainEnvelopeStoreState,
    defaultTrackState,
    gainEnvelopeStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { getClipEndLimit } from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import {
    defaultTransportState,
    tempoMapStore,
    type TempoSourceClock,
    transportStore,
} from '#/modules/Transport/stores';
import { formatBarBeatTick } from '#/modules/Transport/useCases';

import { useMeterInput } from '../../../hooks/useMeterInput';

const EMPTY_TEMPO_MAP = { changes: [] };
const DEFAULT_WAVE_COLOR = '#5a9673';

type UseWaveformSourceOptions = {
    clipId: string;
    bufferId: string;
};

type WaveformSource = {
    clip: Clip | null;
    color: string;
    envelope: ClipGainEnvelope | undefined;
    buffer: AudioBuffer | null;
    clock: TempoSourceClock;
    /** The farthest end the clip may be given, or null when only the editor's own range limits it. */
    endLimit: number | null;
    formatPosition: (beat: number) => string;
};

// The buffer cache announces nothing, so there is nothing to subscribe to: each render reads the snapshot.
const subscribeToNothing = (): (() => void) => () => undefined;

export const useCachedBuffer = (bufferId: string): AudioBuffer | null =>
    useSyncExternalStore(subscribeToNothing, () => getCachedAudioBuffer({ bufferId }));

// The limit comes from that cache and the tempo map, neither of which the clip's id stands for.
const useClipEndLimit = (clipId: string): number | null =>
    useSyncExternalStore(subscribeToNothing, () => getClipEndLimit(clipId));

export const useWaveformSource = ({ clipId, bufferId }: UseWaveformSourceOptions): WaveformSource => {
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
        buffer: useCachedBuffer(bufferId),
        clock: { tempo, changes },
        endLimit: useClipEndLimit(clipId),
        formatPosition: (beat) => formatBarBeatTick({ ...meter, beat }),
    };
};

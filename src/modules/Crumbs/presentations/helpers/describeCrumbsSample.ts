import { midiNoteToName, type SampleCategory, type SampleMeta } from '../../models/CrumbsTypes';

export type CrumbsSampleFact = { term: string; value: string };

const UNKNOWN = '—';

const CATEGORY_WORDS: Record<SampleCategory, string> = {
    percussive: 'Percussive',
    tonal: 'Tonal',
    loop: 'Loop',
    unknown: UNKNOWN,
};

function describeRoot(note: number | null): string {
    if (note === null) {
        return UNKNOWN;
    }
    return midiNoteToName(note);
}

function describeTempo(bpm: number | null): string {
    if (bpm === null) {
        return UNKNOWN;
    }
    return `${bpm.toFixed(1)} BPM`;
}

export function describeCrumbsSample(sample: SampleMeta | null): CrumbsSampleFact[] {
    const facts = { length: UNKNOWN, rate: UNKNOWN, root: UNKNOWN, tempo: UNKNOWN, type: UNKNOWN };
    if (sample) {
        facts.length = `${sample.durationSecs.toFixed(2)} s`;
        facts.rate = `${(sample.sampleRate / 1000).toFixed(1)} kHz`;
        facts.root = describeRoot(sample.detectedRoot);
        facts.tempo = describeTempo(sample.detectedBpm);
        facts.type = CATEGORY_WORDS[sample.category];
    }

    return [
        { term: 'Length', value: facts.length },
        { term: 'Rate', value: facts.rate },
        { term: 'Root', value: facts.root },
        { term: 'Tempo', value: facts.tempo },
        { term: 'Type', value: facts.type },
    ];
}

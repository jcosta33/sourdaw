import { shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';

import type { trackStore } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { ScheduledMidiNote } from './getScheduledMidiNoteIndex';
import type { resolveMidiWindowClips } from './resolveMidiWindowClips';

type Track = NonNullable<(typeof trackStore)['value']>['tracks'][number];
type Clip = ReturnType<typeof resolveMidiWindowClips>[number];
type Pass = {
    track: Partial<Pick<Track, 'midiFx'>>;
    clip: Clip;
    midiState: MidiStoreState;
    notes: readonly ScheduledMidiNote[];
    absoluteOccurrenceIndex: number;
    relativeOccurrenceIndex?: number;
};
type Results = WeakMap<object, WeakMap<object, Map<string, readonly ScheduledMidiNote[]>>>;
type MidiFxWindow = { current: Results; previous: Results };

let bounds: readonly [number, number] | undefined;
let current: Results = new WeakMap();
let previous: Results = new WeakMap();

/** Retain all candidates from two windows, including Yeast's widened lookbehind. */
export function trackMidiFxWindow(fromBeat: number, toBeat: number): (pass: Pass) => readonly ScheduledMidiNote[] {
    if (bounds?.[0] !== fromBeat || bounds[1] !== toBeat) {
        previous = current;
        current = new WeakMap();
        bounds = [fromBeat, toBeat];
    }
    const window = { current, previous };
    return (pass) => trackMidiFxPass(window, pass);
}

function resultsFor(
    results: Results,
    source: object,
    chain: object
): Map<string, readonly ScheduledMidiNote[]> | undefined {
    return results.get(source)?.get(chain);
}

function ensureResults(results: Results, source: object, chain: object): Map<string, readonly ScheduledMidiNote[]> {
    let chains = results.get(source);
    if (!chains) {
        chains = new WeakMap();
        results.set(source, chains);
    }
    let passes = chains.get(chain);
    if (!passes) {
        passes = new Map();
        chains.set(chain, passes);
    }
    return passes;
}

function trackMidiFxPass(
    window: MidiFxWindow,
    { track, clip, midiState, notes, absoluteOccurrenceIndex, relativeOccurrenceIndex }: Pass
): readonly ScheduledMidiNote[] {
    const chain = track.midiFx;
    if (!chain || chain.length === 0) {
        return notes;
    }
    const source = clip.midiTakeSource ?? midiState.notesByClipId[clip.id] ?? notes;
    const clipId = clip.midiTakeSource?.sourceClipId ?? clip.id;
    const geometry: (number | boolean | undefined)[] = [];
    if (clip.midiTakeSource) {
        geometry.push(relativeOccurrenceIndex, clip.startBeat, clip.endBeat, clip.loopEnabled, clip.loopLength);
    }
    const key = JSON.stringify([
        clipId,
        midiState.probabilitySeed,
        absoluteOccurrenceIndex,
        clip.midiTakeRecordingPassIndex,
        geometry,
    ]);
    const found =
        resultsFor(window.current, source, chain)?.get(key) ?? resultsFor(window.previous, source, chain)?.get(key);
    if (found) {
        ensureResults(window.current, source, chain).set(key, found);
        return found;
    }
    const result = applyTrackMidiFx({
        midiFx: chain,
        notes,
        clip,
        projectProbabilitySeed: midiState.probabilitySeed,
        absoluteOccurrenceIndex,
        selectProbability: shouldPlayMidiEvent,
    });
    ensureResults(window.current, source, chain).set(key, result);
    return result;
}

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
export type MidiFxWindow = { current: Results; previous: Results };

let bounds: readonly [number, number] | undefined;
let current: Results = new WeakMap();
let previous: Results = new WeakMap();

/** Retain all candidates from two windows, including Yeast's widened lookbehind. */
export function trackMidiFxWindow(fromBeat: number, toBeat: number): MidiFxWindow {
    if (bounds?.[0] !== fromBeat || bounds[1] !== toBeat) {
        previous = current;
        current = new WeakMap();
        bounds = [fromBeat, toBeat];
    }
    return { current, previous };
}

function resultsFor(
    results: Results,
    source: object,
    chain: object
): Map<string, readonly ScheduledMidiNote[]> | undefined {
    return results.get(source)?.get(chain);
}

function saveResult(
    results: Results,
    source: object,
    chain: object,
    key: string,
    result: readonly ScheduledMidiNote[]
): void {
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
    passes.set(key, result);
}

export function trackMidiFxPass(
    window: MidiFxWindow,
    { track, clip, midiState, notes, absoluteOccurrenceIndex, relativeOccurrenceIndex }: Pass
): readonly ScheduledMidiNote[] {
    const chain = track.midiFx;
    if (!chain || chain.length === 0) {
        return notes;
    }
    const source = clip.midiTakeSource ?? midiState.notesByClipId[clip.id] ?? notes;
    const clipId = clip.midiTakeSource?.sourceClipId ?? clip.id;
    const geometry = clip.midiTakeSource
        ? [relativeOccurrenceIndex, clip.startBeat, clip.endBeat, clip.loopEnabled, clip.loopLength]
        : [];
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
        saveResult(window.current, source, chain, key, found);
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
    saveResult(window.current, source, chain, key, result);
    return result;
}

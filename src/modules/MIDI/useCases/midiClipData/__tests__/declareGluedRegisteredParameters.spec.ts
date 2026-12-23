import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMidiChannelControllerState } from '../../../models/MidiControllerState';
import { type MidiCC, type MidiPitchBend } from '../../../models/MidiNote';
import { applyRegisteredParameterChange } from '../../../services/applyRegisteredParameterChange';
import { isRegisteredParameterController } from '../../../services/registeredParameterState';
import { type MidiStoreStateInput } from '../../../stores/midiStore';

const mocks = vi.hoisted(() => ({
    state: { value: null as MidiStoreStateInput | null },
}));

vi.mock('../../../stores/midiStore', () => ({
    midiStore: {
        get value(): MidiStoreStateInput | null {
            return mocks.state.value;
        },
        set: vi.fn((next: MidiStoreStateInput | null) => {
            mocks.state.value = next;
        }),
    },
}));

const { addMidiCC } = await import('../../midiEvent/addMidiCC');
const { createStoredBendRangeReader } = await import('../createStoredBendRangeReader');
const { declareGluedRegisteredParameters } = await import('../declareGluedRegisteredParameters');
const { prepareMidiClipGlueState } = await import('../prepareMidiClipGlueState');
const { projectChannelBend } = await import('../projectChannelBend');

function cc(id: string, controller: number, value: number, beat: number, channel = 0): MidiCC {
    return { id, controller, value, beat, channel };
}

function selectRpn0(prefix: string, beat: number, channel = 0): MidiCC[] {
    return [cc(`${prefix}-msb`, 101, 0, beat, channel), cc(`${prefix}-lsb`, 100, 0, beat, channel)];
}

function declareRange(prefix: string, semitones: number, beat: number, options?: { closeNull?: boolean }): MidiCC[] {
    const rows = [
        ...selectRpn0(prefix, beat),
        cc(`${prefix}-data-msb`, 6, semitones, beat),
        cc(`${prefix}-data-lsb`, 38, 0, beat),
    ];
    if (options?.closeNull) {
        rows.push(cc(`${prefix}-null-msb`, 101, 127, beat), cc(`${prefix}-null-lsb`, 100, 127, beat));
    }
    return rows;
}

function loadGluedTarget(plan: NonNullable<ReturnType<typeof prepareMidiClipGlueState>>) {
    const target = plan.next.clips.at(-1);
    if (!target) {
        throw new Error('Expected glued target clip');
    }
    mocks.state.value = {
        notesByClipId: { target: target.data.notes.value },
        ccByClipId: { target: target.data.controlChanges.value },
        pitchBendByClipId: { target: target.data.pitchBends.value },
    };
}

function replayChannelState(rows: readonly MidiCC[], channel: number, upToBeat: number) {
    const state = createMidiChannelControllerState();
    const arrived = rows
        .filter(
            (row) => row.channel === channel && row.beat <= upToBeat && isRegisteredParameterController(row.controller)
        )
        .toSorted((first, second) => first.beat - second.beat);
    for (const row of arrived) {
        applyRegisteredParameterChange(state, row.controller, row.value);
    }
    return state;
}

function makeReproTake(
    prefix: string,
    options?: { includeCarriedBend?: boolean }
): {
    controlChanges: MidiCC[];
    pitchBends: MidiPitchBend[];
} {
    const pitchBends: MidiPitchBend[] = [];
    if (options?.includeCarriedBend) {
        pitchBends.push({ id: `${prefix}-bend-carry`, value: 4096, beat: 1.2, channel: 0 });
    }
    return {
        controlChanges: [
            ...declareRange(`${prefix}-r12`, 12, 0.1, { closeNull: true }),
            ...declareRange(`${prefix}-r2`, 2, 1.3),
        ],
        pitchBends,
    };
}

function loadReproSources() {
    const first = makeReproTake('a', { includeCarriedBend: true });
    const second = makeReproTake('b');
    mocks.state.value = {
        notesByClipId: {},
        ccByClipId: { 'source-a': first.controlChanges, 'source-b': second.controlChanges },
        pitchBendByClipId: { 'source-a': first.pitchBends, 'source-b': second.pitchBends },
    };
}

const reproSources = [
    { clipId: 'source-a', visibleStartBeat: 1.35, visibleEndBeat: 2.35, beatOffset: -1.35 },
    { clipId: 'source-b', visibleStartBeat: 1.5, visibleEndBeat: 3.5, beatOffset: -0.5 },
] as const;

describe('declareGluedRegisteredParameters source isolation', () => {
    beforeEach(() => {
        mocks.state.value = {
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };
    });

    it('isolates the second source when a hand edit changes the first source range after its head', () => {
        loadReproSources();

        const plan = prepareMidiClipGlueState({ sources: reproSources, targetClipId: 'target' });
        expect(plan).not.toBeNull();
        loadGluedTarget(plan!);

        addMidiCC('target', 6, 7, 0.5, 0);

        const rows = mocks.state.value.ccByClipId.target ?? [];
        const readRange = createStoredBendRangeReader(rows);
        expect(readRange(0, 0.75)).toBe(7);
        expect(readRange(0, 2)).toBe(2);

        const projected = projectChannelBend({
            clips: [
                {
                    clip: { id: 'target', startBeat: 0, endBeat: 3, offset: 0, loopEnabled: false },
                    controlChanges: rows,
                    pitchBends: [
                        { id: 'probe-1', value: 2048, beat: 0.75, channel: 0 },
                        { id: 'probe-2', value: 2048, beat: 2, channel: 0 },
                    ],
                },
            ],
            frameAtBeat: (beat) => Math.round(beat * 1000),
        });
        expect(projected.find((point) => point.beat === 0.75)?.rangeSemitones).toBe(7);
        expect(projected.find((point) => point.beat === 2)?.rangeSemitones).toBe(2);
    });

    it('isolates the second source when a hand edit on the first source head rewrites its carried-bend return', () => {
        mocks.state.value = {
            notesByClipId: {},
            ccByClipId: {
                'source-a': [...declareRange('a-r12', 12, 0.1), ...declareRange('a-r2', 2, 1.3)],
                'source-b': [...declareRange('b-r12', 12, 0.1), ...declareRange('b-r2', 2, 1.3)],
            },
            pitchBendByClipId: {
                'source-a': [{ id: 'a-bend-carry', value: 4096, beat: 1.2, channel: 0 }],
                'source-b': [],
            },
        };

        const plan = prepareMidiClipGlueState({ sources: reproSources, targetClipId: 'target' });
        expect(plan).not.toBeNull();
        loadGluedTarget(plan!);

        addMidiCC('target', 6, 7, 0, 0);

        const rows = mocks.state.value.ccByClipId.target ?? [];
        const readRange = createStoredBendRangeReader(rows);
        expect(readRange(0, 0.5)).toBe(7);
        expect(readRange(0, 2)).toBe(2);
    });

    it('keeps the second source at 12 when two trims share an identical null-terminated range and source 0 is edited', () => {
        mocks.state.value = {
            notesByClipId: {},
            ccByClipId: {
                'source-a': declareRange('a-r12', 12, 0.1, { closeNull: true }),
                'source-b': declareRange('b-r12', 12, 0.1, { closeNull: true }),
            },
            pitchBendByClipId: {},
        };

        const plan = prepareMidiClipGlueState({
            sources: [
                { clipId: 'source-a', visibleStartBeat: 1, visibleEndBeat: 2, beatOffset: -1 },
                { clipId: 'source-b', visibleStartBeat: 1, visibleEndBeat: 3, beatOffset: 0 },
            ],
            targetClipId: 'target',
        });
        expect(plan).not.toBeNull();
        loadGluedTarget(plan!);

        addMidiCC('target', 101, 0, 0.5, 0);
        addMidiCC('target', 100, 0, 0.5, 0);
        addMidiCC('target', 6, 7, 0.5, 0);

        const rows = mocks.state.value.ccByClipId.target ?? [];
        const readRange = createStoredBendRangeReader(rows);
        expect(readRange(0, 0.75)).toBe(7);
        expect(readRange(0, 2)).toBe(12);
    });

    it('resets the second source to default range 2 and zero data entry MSB when source 0 only selected RPN 0 and source 1 also selected RPN 0', () => {
        mocks.state.value = {
            notesByClipId: {},
            ccByClipId: {
                'source-a': selectRpn0('sel-a', 0.1),
                'source-b': selectRpn0('sel-b', 0.1),
            },
            pitchBendByClipId: {},
        };

        const plan = prepareMidiClipGlueState({
            sources: [
                { clipId: 'source-a', visibleStartBeat: 1, visibleEndBeat: 2, beatOffset: -1 },
                { clipId: 'source-b', visibleStartBeat: 1, visibleEndBeat: 3, beatOffset: 0 },
            ],
            targetClipId: 'target',
        });
        expect(plan).not.toBeNull();
        loadGluedTarget(plan!);

        addMidiCC('target', 6, 7, 0.5, 0);

        const rows = mocks.state.value.ccByClipId.target ?? [];
        expect(createStoredBendRangeReader(rows)(0, 2)).toBe(2);

        const withLoneLsb = [...rows, cc('lsb-in-b', 38, 50, 2, 0)];
        expect(replayChannelState(withLoneLsb, 0, 2).dataEntryMsb).toBe(0);
    });

    it('resets the second source to default range 2 when source 0 only selected RPN 0 and source 1 has no RPN rows', () => {
        mocks.state.value = {
            notesByClipId: {},
            ccByClipId: {
                'source-a': selectRpn0('sel-a', 0.1),
                'source-b': [],
            },
            pitchBendByClipId: {},
        };

        const plan = prepareMidiClipGlueState({
            sources: [
                { clipId: 'source-a', visibleStartBeat: 1, visibleEndBeat: 2, beatOffset: -1 },
                { clipId: 'source-b', visibleStartBeat: 1, visibleEndBeat: 3, beatOffset: 0 },
            ],
            targetClipId: 'target',
        });
        expect(plan).not.toBeNull();
        loadGluedTarget(plan!);

        addMidiCC('target', 6, 7, 0.5, 0);

        const rows = mocks.state.value.ccByClipId.target ?? [];
        expect(createStoredBendRangeReader(rows)(0, 2)).toBe(2);
    });

    it('emits zero control-change rows when neither gluedSoFar nor sourceControlChanges addressed a registered parameter', () => {
        const result = declareGluedRegisteredParameters({
            gluedSoFar: [cc('sustain-0', 64, 127, 0.5, 0)],
            sourceControlChanges: [cc('sustain-1', 64, 0, 0.25, 0)],
            visibleStartBeat: 1,
            glueBeat: 2,
            closingLineBeat: 4,
            carriedBends: [],
            windowBends: [],
            windowControlChanges: [],
            createId: (key) => `cc-glue:target:1:${key}`,
        });

        expect(result.controlChanges).toEqual([]);
        expect(result.carriedBendBeats).toEqual([]);
    });
});

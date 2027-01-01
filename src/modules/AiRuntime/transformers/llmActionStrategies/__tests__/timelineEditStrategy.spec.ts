import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeTimelineEditToolCall, type TimelineEditPorts } from '../timelineEditStrategy';

const projectContext: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 8,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 8,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

// The ports resolve every stated range to beats 32 through 48, so a refusal can only come from the
// strategy reading the stated range itself.
const ports: TimelineEditPorts = {
    resolveRange: () => ({ startBeat: 32, endBeat: 48 }),
};

const SINGLE_POINT_REASON = 'Expected one bar stated as startBar equal to endBar, or a section whose start it opens at';

type SinglePointCall = { name: string; arguments: (range: Record<string, unknown>) => Record<string, unknown> };

const singlePointCalls: readonly SinglePointCall[] = [
    { name: 'addTimeSignatureChange', arguments: (range) => ({ range, numerator: 3, denominator: 4 }) },
    { name: 'removeTimeSignatureChange', arguments: (range) => ({ range }) },
];

function bridge(name: string, args: Record<string, unknown>) {
    return bridgeTimelineEditToolCall({
        call: { name, arguments: args },
        context: projectContext,
        index: 0,
        timelineEditPorts: ports,
    });
}

describe('single-point timeline edits', () => {
    describe.each(singlePointCalls)('$name', (single) => {
        it.each([
            ['bars 9 to 12', { startBar: 9, endBar: 12 }],
            ['the bars before a section', { section: 'Chorus', barsBefore: 2 }],
            ['a multi-beat range', { startBeat: 32, endBeat: 40 }],
        ])('refuses a range stated as %s instead of keeping only its start', (_form, range) => {
            expect(bridge(single.name, single.arguments(range))).toEqual({
                index: 0,
                name: single.name,
                reason: SINGLE_POINT_REASON,
            });
        });

        it.each([
            ['a single bar', { startBar: 9, endBar: 9 }],
            ['a bare section', { section: 'Chorus' }],
        ])('admits a range stated as %s', (_form, range) => {
            const result = bridge(single.name, single.arguments(range));

            expect(result).toMatchObject({ type: single.name });
        });
    });
});

describe('spanned timeline edits', () => {
    const spannedNames = ['deleteTime', 'duplicateTimeRange'] as const;

    it('leaves insertTime to no timeline edit strategy', () => {
        expect(bridge('insertTime', { range: { startBar: 9, endBar: 9 }, durationBars: 2 })).toBeNull();
    });

    it.each(spannedNames)('admits one stated range for %s as beats', (name) => {
        expect(bridge(name, { range: { startBar: 9, endBar: 12 } })).toEqual({
            type: name,
            payload: { startBeat: 32, endBeat: 48 },
        });
    });

    it.each(spannedNames)('refuses %s when the call states no range alone', (name) => {
        for (const args of [{}, { range: { startBar: 9, endBar: 12 }, durationBars: 2 }]) {
            expect(bridge(name, args)).toEqual({
                index: 0,
                name,
                reason: 'Expected exactly one range',
            });
        }
        expect(bridge(name, { range: { startBar: 9 } })).toEqual({
            index: 0,
            name,
            reason: 'Expected one range stated once, as a section, bars or beats',
        });
    });

    it.each(spannedNames)('refuses %s when the range does not end after it starts', (name) => {
        const identityPorts: TimelineEditPorts = {
            resolveRange: (range) => {
                const { startBeat, endBeat } = range;
                if (typeof startBeat !== 'number' || typeof endBeat !== 'number') {
                    throw new TypeError('Expected a beat range');
                }
                return { startBeat, endBeat };
            },
        };
        for (const range of [
            { startBeat: 8, endBeat: 8 },
            { startBeat: 16, endBeat: 8 },
        ]) {
            expect(
                bridgeTimelineEditToolCall({
                    call: { name, arguments: { range } },
                    context: projectContext,
                    index: 0,
                    timelineEditPorts: identityPorts,
                })
            ).toEqual({
                index: 0,
                name,
                reason: 'Expected a range that ends after it starts',
            });
        }
    });
});

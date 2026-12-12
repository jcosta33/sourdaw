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

describe('time edits that create objects under fresh ids', () => {
    it.each([
        ['deleteTime', { range: { startBar: 9, endBar: 12 } }],
        ['insertTime', { range: { startBar: 9, endBar: 9 }, durationBars: 2 }],
        ['duplicateTimeRange', { range: { startBar: 9, endBar: 12 } }],
    ])('leaves %s to no timeline edit strategy', (name, args) => {
        expect(bridge(name, args)).toBeNull();
    });
});

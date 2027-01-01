import { describe, expect, it } from 'vitest';

import { macroReplayRouteByActionType } from '../MacroReplayRoute';

describe('macroReplayRouteByActionType', () => {
    it.each([
        ['reverseClip', { kind: 'forward' }],
        ['deleteTime', { kind: 'forward' }],
        ['insertTime', { kind: 'forward' }],
        ['duplicateTimeRange', { kind: 'forward' }],
        ['editTempoMap', { kind: 'tempo-map' }],
        ['restoreTempoMapEdit', { kind: 'tempo-map' }],
        [
            'insertAutomationLanePoints',
            { kind: 'refuse', reason: 'Automation lane insertions are local edits.', precedence: 0 },
        ],
        [
            'recordHostedParameterTouch',
            { kind: 'refuse', reason: 'Plugin Touch automation requires a live native gesture.', precedence: 0 },
        ],
        ['setLevainIdentity', { kind: 'refuse', reason: 'Levain identity changes are local edits.', precedence: 1 }],
        [
            'setToasterMasterGain',
            { kind: 'refuse', reason: 'Toaster Master gain edits target their original kit.', precedence: 2 },
        ],
        [
            'editMidiNotes',
            {
                kind: 'refuse',
                reason: 'Selective MIDI note edits depend on the original note selection.',
                precedence: 3,
            },
        ],
        [
            'setAuditionOutput',
            { kind: 'refuse', reason: 'Audition output is a session listening choice.', precedence: 4 },
        ],
        [
            'editMixerSnapshot',
            { kind: 'refuse', reason: 'Mixer snapshots belong to the current project.', precedence: 5 },
        ],
        [
            'applyMixerSnapshot',
            { kind: 'refuse', reason: 'Mixer snapshots belong to the current project.', precedence: 5 },
        ],
        ['editLoopStationSlot', { kind: 'refuse', reason: 'Loop slots belong to the open project.', precedence: 5 }],
        [
            'pruneUnreachableYeastRacks',
            {
                kind: 'refuse',
                reason: 'Unreachable Yeast rack pruning is internal maintenance.',
                precedence: 6,
            },
        ],
        ['togglePlayback', { kind: 'replay' }],
    ] as const)('routes %s', (type, expected) => {
        expect(macroReplayRouteByActionType[type]).toEqual(expected);
    });

    it('routes every other action as recorded', () => {
        const special = new Set([
            'reverseClip',
            'deleteTime',
            'insertTime',
            'duplicateTimeRange',
            'editTempoMap',
            'restoreTempoMapEdit',
            'insertAutomationLanePoints',
            'recordHostedParameterTouch',
            'setLevainIdentity',
            'setToasterMasterGain',
            'editMidiNotes',
            'setAuditionOutput',
            'editMixerSnapshot',
            'applyMixerSnapshot',
            'editLoopStationSlot',
            'pruneUnreachableYeastRacks',
        ]);
        const others = Object.entries(macroReplayRouteByActionType).filter(([type]) => !special.has(type));
        expect(others.length).toBeGreaterThan(300);
        expect(others.filter(([, route]) => route.kind !== 'replay')).toEqual([]);
    });

    it('does not read an inherited name as a route', () => {
        expect(Object.hasOwn(macroReplayRouteByActionType, 'constructor')).toBe(false);
    });
});

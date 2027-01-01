import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { admitsBatchYeastEdit, type YeastEditAction } from '../admitsBatchYeastEdit';

const param = (processorId: string, paramId: string): YeastEditAction => ({
    type: 'setYeastProcessorParam',
    payload: { processorId, paramId, value: 1 },
});
const pattern = (processorId: string): YeastEditAction => ({
    type: 'setYeastArpPattern',
    payload: { processorId, steps: [] },
});
const bypass = (processorId: string): YeastEditAction => ({
    type: 'setYeastProcessorBypass',
    payload: { processorId, bypassed: true, expectedBypassed: false },
});
const reorder = (processorId: string): YeastEditAction => ({
    type: 'reorderYeastProcessor',
    payload: { processorId, toIndex: 0, expectedOrder: ['a', 'b'] },
});
const add = (processorId: string): AppAction => ({
    type: 'addYeastProcessor',
    payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator' },
});
const remove = (processorId: string): AppAction => ({
    type: 'removeYeastProcessor',
    payload: {
        processorId,
        expectedProcessor: { id: processorId, type: 'arpeggiator', name: 'Arpeggiator', bypassed: false },
        expectedIndex: 0,
    },
});
const neutral: AppAction = { type: 'renameTrack', payload: { trackId: 't', name: 'T' } };

/** Whether the edit at index 0 is admitted next to `others`. */
function admits(edit: YeastEditAction, ...others: AppAction[]): boolean {
    return admitsBatchYeastEdit(edit, { actions: [edit, ...others], actionIndex: 0 });
}

describe('admitsBatchYeastEdit', () => {
    it('admits a single action', () => {
        expect(admitsBatchYeastEdit(param('a', 'gate'))).toBe(true);
        expect(admits(param('a', 'gate'))).toBe(true);
    });

    it.each([
        { name: 'the same key', edit: param('a', 'gate'), other: param('a', 'gate') },
        { name: 'two keys', edit: param('a', 'gate'), other: param('a', 'swing') },
        {
            name: 'an arp key and another arp key',
            edit: param('a', 'pattern_len'),
            other: param('a', 'pattern_0_gate'),
        },
        { name: 'a key and the bypass', edit: param('a', 'gate'), other: bypass('a') },
        { name: 'a key outside the pattern and the pattern', edit: param('a', 'gate'), other: pattern('a') },
        { name: 'the bypass and the pattern', edit: bypass('a'), other: pattern('a') },
        { name: 'two patterns', edit: pattern('a'), other: pattern('a') },
        { name: 'the order and a key', edit: reorder('a'), other: param('a', 'gate') },
        { name: 'the order twice', edit: reorder('a'), other: reorder('b') },
        {
            name: 'an arp key and the pattern of another processor',
            edit: param('a', 'pattern_len'),
            other: pattern('b'),
        },
        { name: 'a key and the addition of another processor', edit: param('a', 'gate'), other: add('b') },
        { name: 'a key and the removal of another processor', edit: param('a', 'gate'), other: remove('b') },
        { name: 'an unrelated action', edit: param('a', 'gate'), other: neutral },
    ])('admits $name', ({ edit, other }) => {
        expect(admits(edit, other)).toBe(true);
    });

    it.each([
        { name: 'an arp key then the pattern', edit: param('a', 'pattern_len'), other: pattern('a') },
        { name: 'the pattern then an arp key', edit: pattern('a'), other: param('a', 'pattern_len') },
        { name: 'a key and the removal of its processor', edit: param('a', 'gate'), other: remove('a') },
        { name: 'a key and the addition of its processor', edit: param('a', 'gate'), other: add('a') },
        { name: 'the bypass and the removal of its processor', edit: bypass('a'), other: remove('a') },
        { name: 'the pattern and the removal of its processor', edit: pattern('a'), other: remove('a') },
        { name: 'the order and the removal of any processor', edit: reorder('a'), other: remove('b') },
        { name: 'the order and the addition of any processor', edit: reorder('a'), other: add('b') },
    ])('refuses $name', ({ edit, other }) => {
        expect(admits(edit, other)).toBe(false);
    });

    it.each([
        'newProject',
        'loadPreset',
        'restoreProjectVersion',
        'repairProjectData',
        'importDawProject',
        'removeAllTracks',
        'restoreTracks',
        'undo',
        'redo',
        'playMacro',
        'selectTrack',
        'addTrack',
        'removeTrack',
        'restoreTrack',
        'restoreTrackGroupMemberships',
        'duplicateTrack',
        'discardCreatedTrack',
        'discardCreatedTracks',
        'addDevice',
        'removeDevice',
        'restoreDevice',
        'reorderDevices',
    ] as const)('refuses an edit next to %s, which may rewrite or retarget the rack', (type) => {
        const wide = { type, payload: {} } as unknown as AppAction;
        expect(admits(param('a', 'gate'), wide)).toBe(false);
    });

    it('checks every other action of the batch, before and after the edit', () => {
        const edit = param('a', 'pattern_len');
        expect(admitsBatchYeastEdit(edit, { actions: [pattern('a'), edit], actionIndex: 1 })).toBe(false);
        expect(admitsBatchYeastEdit(edit, { actions: [edit, neutral, pattern('a')], actionIndex: 0 })).toBe(false);
    });

    it('admits a parameter edit after an earlier addition of its processor', () => {
        const edit = param('a', 'gate');
        expect(admitsBatchYeastEdit(edit, { actions: [add('a'), edit], actionIndex: 1 })).toBe(true);
    });

    it('still refuses a parameter edit before a later addition of its processor', () => {
        const edit = param('a', 'gate');
        expect(admitsBatchYeastEdit(edit, { actions: [edit, add('a')], actionIndex: 0 })).toBe(false);
    });

    it('admits a parameter edit before a later removal of its processor only during recorded history replay', () => {
        const edit = param('a', 'gate');
        expect(
            admitsBatchYeastEdit(edit, {
                actions: [edit, remove('a')],
                actionIndex: 0,
                replaysRecordedHistory: true,
            })
        ).toBe(true);
        expect(
            admitsBatchYeastEdit(edit, {
                actions: [edit, remove('a')],
                actionIndex: 0,
            })
        ).toBe(false);
        expect(
            admitsBatchYeastEdit(edit, {
                actions: [edit, remove('a')],
                actionIndex: 0,
                replaysRecordedHistory: false,
            })
        ).toBe(false);
    });
});

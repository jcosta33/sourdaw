import { describe, expect, it } from 'vitest';

import { changesLinkedValuesByActionType } from '../ChangesLinkedValuesByActionType';

describe('changesLinkedValuesByActionType', () => {
    it('withholds lane creation, automation controls, audition output, CLAP auxiliary returns, and mixer snapshots from changing source points', () => {
        const unchanged = Object.entries(changesLinkedValuesByActionType)
            .filter(([, changes]) => !changes)
            .map(([type]) => type);

        expect(unchanged.toSorted()).toEqual([
            'addAutomationLane',
            'applyMixerSnapshot',
            'editMixerSnapshot',
            'setAuditionOutput',
            'setAutomationLaneEnabled',
            'setAutomationMode',
            'setClapAuxReturn',
        ]);
    });

    it('counts an action type the list does not withhold as changing linked values', () => {
        expect(changesLinkedValuesByActionType.addAutomationPoint).toBe(true);
    });
});

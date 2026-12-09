import { describe, expect, it } from 'vitest';

import { changesLinkedValuesByActionType } from '../ChangesLinkedValuesByActionType';

describe('changesLinkedValuesByActionType', () => {
    it('withholds lane creation, automation controls, audition output, and CLAP auxiliary returns from changing source points', () => {
        const unchanged = Object.entries(changesLinkedValuesByActionType)
            .filter(([, changes]) => !changes)
            .map(([type]) => type);

        expect(unchanged.toSorted()).toEqual([
            'addAutomationLane',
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

import { describe, expect, it } from 'vitest';

import { changesLinkedValuesByActionType } from '../ChangesLinkedValuesByActionType';

describe('changesLinkedValuesByActionType', () => {
    it('withholds exactly lane creation, loop slot and mixer snapshot edits, automation controls, audition output, and CLAP auxiliary returns from changing source points', () => {
        const unchanged = Object.entries(changesLinkedValuesByActionType)
            .filter(([, changes]) => !changes)
            .map(([type]) => type);

        expect(unchanged.toSorted()).toEqual([
            'addAutomationLane',
            'applyMixerSnapshot',
            'editLoopStationSlot',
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

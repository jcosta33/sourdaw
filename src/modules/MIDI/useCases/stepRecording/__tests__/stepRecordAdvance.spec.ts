import { afterEach, describe, expect, it } from 'vitest';

import { stepRecordStore } from '../../../stores/stepRecordStore';
import { setPianoRollGridSnap } from '../../setPianoRollGridSnap';
import { stepRecordAdvance } from '../stepRecordAdvance';

import { makeStepRecordState, resetStepRecordNavigationStores } from './stepRecordNavigationTestHelpers';

describe('stepRecordAdvance', () => {
    afterEach(() => {
        resetStepRecordNavigationStores();
    });

    it('should not change the current beat when step recording is inactive', () => {
        setPianoRollGridSnap(0.5);
        stepRecordStore.set(makeStepRecordState({ active: false, currentBeat: 2 }));

        stepRecordAdvance();

        expect(stepRecordStore.value?.currentBeat).toBe(2);
    });

    it.each([0.5, 0.125, 1])('should add a Snap of %s beats to the current beat', (gridSnap) => {
        setPianoRollGridSnap(gridSnap);
        stepRecordStore.set(makeStepRecordState({ active: true, currentBeat: 2 }));

        stepRecordAdvance();

        expect(stepRecordStore.value?.currentBeat).toBe(2 + gridSnap);
    });

    it('should follow a Snap changed between two steps', () => {
        setPianoRollGridSnap(0.5);
        stepRecordStore.set(makeStepRecordState({ active: true, currentBeat: 2 }));

        stepRecordAdvance();
        setPianoRollGridSnap(0.125);
        stepRecordAdvance();

        expect(stepRecordStore.value?.currentBeat).toBe(2.625);
    });
});

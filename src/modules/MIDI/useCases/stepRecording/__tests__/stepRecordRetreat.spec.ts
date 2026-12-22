import { afterEach, describe, expect, it } from 'vitest';

import { stepRecordStore } from '../../../stores/stepRecordStore';
import { setPianoRollGridSnap } from '../../setPianoRollGridSnap';
import { stepRecordRetreat } from '../stepRecordRetreat';

import { makeStepRecordState, resetStepRecordNavigationStores } from './stepRecordNavigationTestHelpers';

describe('stepRecordRetreat', () => {
    afterEach(() => {
        resetStepRecordNavigationStores();
    });

    it('should not change the current beat when step recording is inactive', () => {
        setPianoRollGridSnap(0.5);
        stepRecordStore.set(makeStepRecordState({ active: false, currentBeat: 2 }));

        stepRecordRetreat();

        expect(stepRecordStore.value?.currentBeat).toBe(2);
    });

    it.each([0.5, 0.125, 1])('should subtract a Snap of %s beats from the current beat', (gridSnap) => {
        setPianoRollGridSnap(gridSnap);
        stepRecordStore.set(makeStepRecordState({ active: true, currentBeat: 2 }));

        stepRecordRetreat();

        expect(stepRecordStore.value?.currentBeat).toBe(2 - gridSnap);
    });

    it('should follow a Snap changed between two steps', () => {
        setPianoRollGridSnap(0.5);
        stepRecordStore.set(makeStepRecordState({ active: true, currentBeat: 2 }));

        stepRecordRetreat();
        setPianoRollGridSnap(0.125);
        stepRecordRetreat();

        expect(stepRecordStore.value?.currentBeat).toBe(1.375);
    });

    it('should clamp the current beat to zero', () => {
        setPianoRollGridSnap(0.5);
        stepRecordStore.set(makeStepRecordState({ active: true, currentBeat: 0.125 }));

        stepRecordRetreat();

        expect(stepRecordStore.value?.currentBeat).toBe(0);
    });
});

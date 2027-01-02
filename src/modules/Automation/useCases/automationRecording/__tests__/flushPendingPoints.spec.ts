import { describe, it, expect, beforeEach } from 'vitest';

import { createAutomationLane } from '../../../models/Automation';
import { automationStore } from '../../../stores/automationStore';
import { flushPendingPoints } from '../flushPendingPoints';
import { activeRecording, pendingOwners, pendingPoints } from '../recordingSessionState';

describe('flushPendingPoints', () => {
    beforeEach(() => {
        activeRecording.clear();
        pendingPoints.clear();
        pendingOwners.clear();
        automationStore.set({ lanes: [] });
    });

    it('should not write lane points when pending list is empty', () => {
        const lane = createAutomationLane('t1', 'gain', 'Gain');
        automationStore.set({ lanes: [lane] });
        activeRecording.set('t1::gain', {
            trackId: 't1',
            parameterId: 'gain',
            startBeat: 0,
            lastValue: null,
        });

        flushPendingPoints('t1::gain');

        expect(automationStore.value?.lanes[0]?.points).toEqual([]);
    });

    it('should not write lane points when the session is missing', () => {
        const lane = createAutomationLane('t1', 'gain', 'Gain');
        automationStore.set({ lanes: [lane] });
        pendingPoints.set('t1::gain', [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }]);

        flushPendingPoints('t1::gain');

        expect(automationStore.value?.lanes[0]?.points).toEqual([]);
        expect(pendingPoints.get('t1::gain')).toEqual([{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }]);
    });

    it('should no-op when no lane exists for the session', () => {
        const point = { beat: 1, value: 0.5, curve: 'linear' as const, tension: 0 };
        pendingPoints.set('t1::gain', [point]);
        activeRecording.set('t1::gain', {
            trackId: 't1',
            parameterId: 'gain',
            startBeat: 0,
            lastValue: null,
        });

        flushPendingPoints('t1::gain');

        expect(automationStore.value?.lanes).toEqual([]);
        expect(pendingPoints.get('t1::gain')).toEqual([point]);
    });

    it('should flush pending points into the automation lane and clear them when lane exists', () => {
        const lane = createAutomationLane('t1', 'gain', 'Gain');
        automationStore.set({ lanes: [lane] });
        const point = { beat: 1, value: 0.5, curve: 'linear' as const, tension: 0 };
        pendingPoints.set('t1::gain', [point]);
        activeRecording.set('t1::gain', {
            trackId: 't1',
            parameterId: 'gain',
            startBeat: 0,
            lastValue: null,
        });

        flushPendingPoints('t1::gain');

        expect(automationStore.value?.lanes[0]?.points).toEqual([point]);
        expect(pendingPoints.get('t1::gain')).toEqual([]);
    });
});

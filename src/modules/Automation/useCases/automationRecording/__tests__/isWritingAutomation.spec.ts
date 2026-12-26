import { beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { createAutomationLane } from '../../../models/Automation';
import { automationStore } from '../../../stores/automationStore';
import { isWritingAutomation } from '../isWritingAutomation';
import { recordAutomationValue } from '../recordAutomationValue';
import { setAutomationRecordingDependencies } from '../recordingDependencies';
import { releaseTouchAutomation } from '../releaseTouchAutomation';
import { startAutomationRecording } from '../startAutomationRecording';

type Mode = 'read' | 'write' | 'touch' | 'latch';

/** Play a project holding one gain lane on a track in `automationMode`. */
const playTrackIn = (automationMode: Mode) => {
    const track = createTrack({ id: 't1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({ tracks: [{ ...track, automationMode }], selectedTrackId: null, ghostClips: [] });
    automationStore.set({ lanes: [createAutomationLane('t1', 'gain', 'Gain')] });
    transportStore.set({ ...defaultTransportState, isPlaying: true });
    startAutomationRecording();
};

const moveControl = () => {
    recordAutomationValue('t1', 'gain', 0.5, 1);
};

describe('isWritingAutomation', () => {
    beforeEach(() => {
        setAutomationRecordingDependencies({
            getAudioContext: () => ({ baseLatency: 0, outputLatency: 0 }) as AudioContext,
            getCompensationDelay: () => 0,
        });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        startAutomationRecording();
    });

    it('is false with no recording session', () => {
        expect(isWritingAutomation()).toBe(false);
    });

    it.each(['write', 'touch', 'latch'] as const)('is false while %s is armed without a gesture', (mode) => {
        playTrackIn(mode);

        expect(isWritingAutomation()).toBe(false);
    });

    it.each(['write', 'latch', 'touch'] as const)('is true after a gesture in %s', (mode) => {
        playTrackIn(mode);

        moveControl();

        expect(isWritingAutomation()).toBe(true);
    });

    it.each(['touch', 'latch'] as const)('is false once a %s control is released', (mode) => {
        playTrackIn(mode);
        moveControl();

        releaseTouchAutomation('t1', 'gain');

        expect(isWritingAutomation()).toBe(false);
    });

    it.each(['write', 'latch', 'touch'] as const)('is false for a %s gesture on a parameter with no lane', (mode) => {
        playTrackIn(mode);
        automationStore.set({ lanes: [] });
        startAutomationRecording();

        moveControl();

        expect(isWritingAutomation()).toBe(false);
    });

    it('is false for a gesture in Read', () => {
        playTrackIn('read');

        moveControl();

        expect(isWritingAutomation()).toBe(false);
    });
});

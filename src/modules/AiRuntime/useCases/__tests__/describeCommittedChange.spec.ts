import { describe, expect, it } from 'vitest';

import { describeAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { describeCommittedChange } from '../describeCommittedChange';

const removeClip: AppAction = { type: 'removeClip', payload: { clipId: 'clip-7f3a' } };

const renderChorus: AppAction = {
    type: 'renderProjectSections',
    payload: {
        sectionIds: ['section-4c1d'],
        jobs: [
            {
                jobId: 'job-9e2b',
                sectionId: 'section-4c1d',
                sectionName: 'Chorus',
                startBeat: 16,
                endBeat: 32,
                sampleRate: 48000,
                tailSeconds: 2,
            },
        ],
    },
};

function historyEntry(label: string, action: AppAction, inverseAction: AppAction | null = null) {
    return {
        id: 'entry-1',
        label,
        timestamp: 0,
        source: 'prompt' as const,
        kind: 'action' as const,
        action,
        inverseAction,
    };
}

describe('describeCommittedChange', () => {
    it('drops an id the label carries in brackets', () => {
        const entry = historyEntry('Remove clip "Hook" (clip-7f3a)', removeClip);

        expect(describeCommittedChange(entry, [])).toEqual({
            name: null,
            detail: 'Remove clip "Hook"',
            statesValue: false,
        });
    });

    it('drops an id the payload holds in an array of ids', () => {
        const entry = historyEntry('Render Chorus (section-7a90)', {
            type: 'renderProjectSections',
            payload: { sectionIds: ['section-7a90'] },
        });

        expect(describeCommittedChange(entry, []).detail).toBe('Render Chorus');
    });

    it('drops an id the payload holds in an object nested in an array', () => {
        const entry = historyEntry('Render Chorus (job-9e2b)', renderChorus);

        expect(describeCommittedChange(entry, []).detail).toBe('Render Chorus');
    });

    it.each<[string, string, AppAction]>([
        [
            'paramId',
            'Set threshold to -18 dB',
            { type: 'setDeviceParameter', payload: { deviceId: 'device-5d20', paramId: 'threshold', value: -18 } },
        ],
        [
            'parameterId',
            'Add cutoff automation',
            {
                type: 'addAutomationLane',
                payload: { trackId: 'track-5d20', parameterId: 'cutoff', parameterName: 'Cutoff' },
            },
        ],
    ])('keeps the words of a parameter the payload names as %s', (_key, label, action) => {
        expect(describeCommittedChange(historyEntry(label, action), []).detail).toBe(label);
    });

    it('describes the action when the id is part of the label itself', () => {
        const entry = historyEntry('Remove clip clip-7f3a', removeClip);

        const { detail } = describeCommittedChange(entry, []);

        expect(detail).toBe(describeAction(removeClip));
        expect(detail).not.toContain('clip-7f3a');
    });

    it('keeps the history label for a track the project no longer holds', () => {
        const entry = historyEntry('Mute the vocal', {
            type: 'muteTrack',
            payload: { trackId: 'track-gone', muted: true, expectedMuted: false },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-keys', name: 'Keys' }])).toEqual({
            name: null,
            detail: 'Mute the vocal',
            statesValue: false,
            unnamed: true,
        });
    });

    it.each([
        ['Sub', 'Rename track to "Sub"'],
        ['Keys (L)', 'Rename track to "Keys (L)"'],
    ])('does not repeat the name %s before a label that already names it', (name, label) => {
        const entry = historyEntry(label, { type: 'renameTrack', payload: { trackId: 'track-bass', name } });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name }])).toEqual({
            name: null,
            detail: label,
            statesValue: false,
        });
    });

    it('names the track before a label that only holds its name inside a longer word', () => {
        const entry = historyEntry('Add Bassline', {
            type: 'renameTrack',
            payload: { trackId: 'track-bass', name: 'x' },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name: 'Bass' }])).toEqual({
            name: 'Bass',
            detail: 'Add Bassline',
            statesValue: false,
        });
    });

    it('states the value of a mixer change after the track name, whatever its label says', () => {
        const entry = historyEntry('Mute Bass', {
            type: 'muteTrack',
            payload: { trackId: 'track-bass', muted: true, expectedMuted: false },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name: 'Bass' }])).toEqual({
            name: 'Bass',
            detail: 'Muted',
            statesValue: true,
        });
    });

    const send = { trackId: 'track-keys', busId: 'bus-verb' };
    const sendTracks = [
        { id: 'track-keys', name: 'Keys' },
        { id: 'bus-verb', name: 'Reverb' },
    ];

    it.each<[string, AppAction, string]>([
        [
            'a tap point moved before the fader',
            {
                type: 'setSend',
                payload: { ...send, level: 0.5, preFader: false, expectedLevel: 0.5, expectedPreFader: true },
            },
            '−6.0 dB, pre-fader',
        ],
        [
            'a tap point moved after the fader',
            {
                type: 'setSend',
                payload: { ...send, level: 0.5, preFader: true, expectedLevel: 0.5, expectedPreFader: false },
            },
            '−6.0 dB, post-fader',
        ],
        [
            'an added pre-fader send',
            { type: 'removeSend', payload: { ...send, expectedLevel: 0.5, expectedPreFader: true } },
            '−6.0 dB, pre-fader',
        ],
    ])('states the level and tap point of %s', (_change, inverseAction, detail) => {
        const entry = historyEntry('Send change', { type: 'setSend', payload: send }, inverseAction);

        expect(describeCommittedChange(entry, sendTracks)).toEqual({
            name: 'Keys',
            lead: 'Send to Reverb',
            detail,
            statesValue: true,
        });
    });

    it('names the bus of a removed send', () => {
        const entry = historyEntry(
            'Remove send',
            { type: 'removeSend', payload: send },
            { type: 'addSend', payload: { ...send, level: 0.5, preFader: false } }
        );

        expect(describeCommittedChange(entry, sendTracks)).toEqual({
            name: 'Keys',
            detail: 'Remove send to Reverb',
            statesValue: false,
        });
    });

    it('states the level a send change left, naming its bus', () => {
        const entry = historyEntry(
            'Set send level',
            { type: 'setSend', payload: { ...send, level: 0.5 } },
            {
                type: 'setSend',
                payload: { ...send, level: 0.8, preFader: false, expectedLevel: 0.5, expectedPreFader: false },
            }
        );

        expect(describeCommittedChange(entry, sendTracks)).toEqual({
            name: 'Keys',
            lead: 'Send to Reverb',
            detail: '−6.0 dB',
            statesValue: true,
        });
    });

    it('states the level a master change left, under the name of the master strip', () => {
        const entry = historyEntry(
            'Set master gain',
            { type: 'setMasterGain', payload: { gain: 0.5 } },
            { type: 'restoreMasterGain', payload: { expectedPercent: 50, replacementPercent: 80 } }
        );

        expect(describeCommittedChange(entry, [])).toEqual({
            name: 'Master',
            detail: 'Volume −6.0 dB',
            statesValue: true,
        });
    });
});

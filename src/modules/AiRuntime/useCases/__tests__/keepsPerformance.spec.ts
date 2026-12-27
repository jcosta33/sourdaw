import { describe, expect, it } from 'vitest';

import { keepsPerformance } from '../keepsPerformance';

describe('whether a batch keeps the performance', () => {
    it.each([
        ['a compressor insert and its parameters', ['addDevice', 'setDeviceParameter', 'setDeviceParameter']],
        ['a new send', ['addSend']],
        ['a fader move', ['setTrackGain']],
        ['an automation write', ['automateTrackGainRange']],
        ['an insert beside a track rename', ['addDevice', 'renameTrack']],
        ['an insert beside a new bus', ['addDevice', 'createBus']],
    ])('holds for %s', (_label, operations) => {
        expect(keepsPerformance(operations)).toBe(true);
    });

    it.each([
        'addMarker',
        'addSection',
        'addTrack',
        'createBus',
        'normalizeClip',
        'removeMarker',
        'removeSection',
        'renameClip',
        'renameSection',
        'renameTrack',
        'selectTake',
        'setClipFade',
        'setClipGain',
        'splitClip',
    ])('holds for %s, which leaves the material in place', (operation) => {
        expect(keepsPerformance([operation])).toBe(true);
    });

    it.each([
        ['a clip move', ['moveClip']],
        ['a clip removal', ['removeClip']],
        ['a note edit', ['editMidiNotes']],
        ['a tempo change', ['setTempo']],
        ['a clip mute', ['muteClip']],
        ['an arpeggiator added to a Yeast rack', ['addYeastProcessor']],
        ['an operation with no declared effect', ['warpTheTape']],
        ['an insert beside a clip move', ['addDevice', 'moveClip']],
        ['a start trim', ['trimClipStart']],
        ['a content slip', ['slipClipContent']],
        ['a clip duplicate', ['duplicateClip']],
        ['a stretch', ['setClipStretchRatio']],
        ['a track removal', ['removeTrack']],
        ['a track reorder', ['reorderTrack']],
    ])('does not hold for %s', (_label, operations) => {
        expect(keepsPerformance(operations)).toBe(false);
    });

    it.each([
        'automateParameterRange',
        'addAutomationLane',
        'addAutomationPoint',
        'setAutomationLaneEnabled',
        'setAutomationMode',
        'scaleAutomation',
        'stretchAutomation',
        'invertAutomation',
        'reverseAutomation',
        'thinAutomation',
        'quantizeAutomation',
    ])('does not hold for %s, whose lane can be a Toaster swing lane', (operation) => {
        expect(keepsPerformance([operation])).toBe(false);
    });
});

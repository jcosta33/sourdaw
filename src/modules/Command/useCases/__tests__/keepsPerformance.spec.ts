import { describe, expect, it } from 'vitest';

import { keepsPerformance } from '../keepsPerformance';

describe('whether a batch keeps the performance', () => {
    it.each([
        [
            'a compressor insert and its parameters',
            [
                { operation: 'addDevice', arguments: { trackId: 'drums', deviceType: 'builtin-compressor' } },
                {
                    operation: 'setDeviceParameter',
                    arguments: { deviceId: 'drums-compressor', paramId: 'comp-threshold', value: -12 },
                },
                {
                    operation: 'setDeviceParameter',
                    arguments: { deviceId: 'drums-compressor', paramId: 'comp-ratio', value: 4 },
                },
            ],
        ],
        [
            'a gain insert and its level',
            [
                { operation: 'addDevice', arguments: { trackId: 'drums', deviceType: 'builtin-gain' } },
                {
                    operation: 'setDeviceParameter',
                    arguments: { deviceId: 'drums-gain', paramId: 'gain-level', value: -3 },
                },
            ],
        ],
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
        ['a clip split', ['splitClip']],
        ['a device removal', ['removeDevice']],
        ['a device bypass', ['bypassDevice']],
        ['a compressor insert beside a device removal', ['addDevice', 'removeDevice']],
        ['a compressor insert beside a device bypass', ['addDevice', 'bypassDevice']],
    ])('does not hold for %s', (_label, operations) => {
        expect(keepsPerformance(operations)).toBe(false);
    });

    it.each(['levain', 'Levain'])(
        'does not hold for adding Levain by %s, whose default humanize delays fresh note starts',
        (deviceType) => {
            expect(keepsPerformance([{ operation: 'addDevice', arguments: { trackId: 'drums', deviceType } }])).toBe(
                false
            );
        }
    );

    it.each([
        ['humanize', { deviceId: 'levain', paramId: 'humanize', value: 1 }],
        ['ensembleTiming', { deviceId: 'levain', paramId: 'ensembleTiming', value: 1 }],
        ['swing', { deviceId: 'toaster', paramId: 'swing', value: 0.5 }],
    ])('does not hold for a %s device parameter change', (_label, argumentsValue) => {
        expect(keepsPerformance([{ operation: 'setDeviceParameter', arguments: argumentsValue }])).toBe(false);
    });

    it('holds for a device parameter change that leaves note timing alone', () => {
        expect(
            keepsPerformance([
                {
                    operation: 'setDeviceParameter',
                    arguments: { deviceId: 'compressor', paramId: 'comp-makeup', value: 3 },
                },
                {
                    operation: 'setDeviceParameter',
                    arguments: { deviceId: 'drums-gain', paramId: 'gain-level', value: -3 },
                },
            ])
        ).toBe(true);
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

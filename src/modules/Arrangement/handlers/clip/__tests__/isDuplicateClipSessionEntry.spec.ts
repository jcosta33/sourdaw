import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { isDuplicateClipSessionEntry, isDuplicateClipToNextBarSessionEntry } from '../isDuplicateClipSessionEntry';

function asEntry(entry: unknown): HandlerSessionActionEntry {
    return entry as HandlerSessionActionEntry;
}

function makeClip(id: string, startBeat: number, endBeat: number, name: string, trackId = 't1') {
    return {
        id,
        trackId,
        name,
        startBeat,
        endBeat,
        type: 'midi' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function makeLane(id: string, clipId: string, beat: number, value: number, trackId = 't1') {
    return {
        id,
        trackId,
        clipId,
        parameterId: 'gain',
        parameterName: 'Gain',
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 2,
        points: [{ id: `pt-${id}`, beat, value, curve: 'linear' as const, tension: 0 }],
        objects: [{ id: `obj-${id}`, laneId: id, startBeat: beat, endBeat: beat + 1, points: [], name: `Obj ${id}` }],
    };
}

function makeGuard(copyId: string, trackId = 't1') {
    return {
        entityJson: JSON.stringify(makeClip(copyId, 0, 4, 'Copy', trackId)),
        midiByClipIdJson: JSON.stringify({
            [copyId]: {
                notes: { present: false, value: [] },
                cc: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
                migrated: false,
            },
        }),
        clipSatellitesJson: JSON.stringify([{ clipId: copyId, gainEnvelope: null, warpState: null }]),
        clipAutomationLanesJson: JSON.stringify([makeLane('lane-copy', copyId, 1, 0.5, trackId)]),
    };
}

describe('duplicate clip session validators (#8312 slice 2)', () => {
    it('validates duplicateClip exact clip snapshot, serialized MIDI entry, lane trackId, and retiredTakeLanes trackId', () => {
        const valid = {
            action: { type: 'duplicateClip', payload: { clipId: 'src', targetClipId: 'copy' } },
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: 'copy', generatedMidiStateGuard: makeGuard('copy') },
            },
        };
        expect(isDuplicateClipSessionEntry(asEntry(valid))).toBe(true);
        expect(
            isDuplicateClipToNextBarSessionEntry(
                asEntry({ ...valid, action: { ...valid.action, type: 'duplicateClipToNextBar' } })
            )
        ).toBe(true);

        const tamperGuard = (overrides: Record<string, unknown>) =>
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: { clipId: 'copy', generatedMidiStateGuard: { ...makeGuard('copy'), ...overrides } },
                    },
                })
            );
        expect(tamperGuard({ entityJson: JSON.stringify({ id: 'copy' }) })).toBe(false);
        expect(tamperGuard({ entityJson: JSON.stringify(makeClip('copy', -1, 4, 'Copy')) })).toBe(false);
        expect(tamperGuard({ midiByClipIdJson: JSON.stringify({}) })).toBe(false);
        expect(tamperGuard({ midiByClipIdJson: JSON.stringify({ other: {} }) })).toBe(false);
        expect(tamperGuard({ clipAutomationLanesJson: JSON.stringify([makeLane('l-x', 'copy', 1, 0.5, 't2')]) })).toBe(
            false
        );
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    action: { type: 'duplicateClip', payload: { clipId: 'same', targetClipId: 'same' } },
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: { clipId: 'same', generatedMidiStateGuard: makeGuard('same') },
                    },
                })
            )
        ).toBe(false);
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    redoAction: { type: 'duplicateClip', payload: { clipId: 'src', targetClipId: 'copy' } },
                })
            )
        ).toBe(false);
        const withTakeLane = (trackId: string) =>
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: {
                            clipId: 'copy',
                            generatedMidiStateGuard: makeGuard('copy'),
                            retiredTakeLanes: [
                                { laneIndex: 0, lane: { id: 'tl-1', trackId, takes: [], activeCompRegions: [] } },
                            ],
                        },
                    },
                })
            );
        expect(withTakeLane('t1')).toBe(true);
        expect(withTakeLane('t2')).toBe(false);
    });
});

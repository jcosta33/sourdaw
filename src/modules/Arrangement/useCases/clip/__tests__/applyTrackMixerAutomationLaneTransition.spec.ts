import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type AutomationPointSnapshot } from '#/modules/Automation/events';
import { automationStore } from '#/modules/Automation/stores';

import { type ClipAutomationLaneSnapshot } from '../../../events/arrangementClipStateSnapshots';
import { applyTrackMixerAutomationLaneTransition } from '../applyTrackMixerAutomationLaneTransition';

function lane(
    id: string,
    overrides: Partial<ClipAutomationLaneSnapshot> = {},
    points: readonly AutomationPointSnapshot[] = [{ id: 'p1', beat: 0, value: 0.5, curve: 'linear', tension: 0 }]
): ClipAutomationLaneSnapshot {
    return {
        id,
        trackId: 'track-1',
        parameterId: 'gain',
        parameterName: 'Gain',
        points,
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
        ...overrides,
    };
}

function setLiveLanes(lanes: readonly ClipAutomationLaneSnapshot[]): void {
    automationStore.set({ lanes: structuredClone(lanes) as never });
}

function liveLaneIds(): string[] {
    return (automationStore.value?.lanes ?? []).map((live) => live.id).sort();
}

describe('applyTrackMixerAutomationLaneTransition', () => {
    beforeEach(() => {
        automationStore.set({ lanes: [] });
    });

    afterEach(() => {
        automationStore.set({ lanes: [] });
    });

    it('retires track-level gain/pan lanes while preserving device, clip-scoped, and foreign-track lanes', () => {
        const gainLane = lane('lane-gain', { parameterId: 'gain' });
        const panLane = lane('lane-pan', { parameterId: 'pan' });
        const deviceLane = lane('lane-device', { parameterId: 'drive' });
        const clipLane = lane('lane-clip', { clipId: 'clip-1', parameterId: 'gain' });
        const foreignLane = lane('lane-foreign', { trackId: 'track-2', parameterId: 'gain' });
        setLiveLanes([gainLane, panLane, deviceLane, clipLane, foreignLane]);

        expect(applyTrackMixerAutomationLaneTransition('track-1', [gainLane, panLane], [])).toBe(true);
        expect(liveLaneIds()).toEqual(['lane-clip', 'lane-device', 'lane-foreign']);
    });

    it('restores retired mixer lanes back on undo', () => {
        const gainLane = lane('lane-gain', { parameterId: 'gain' });
        const panLane = lane('lane-pan', { parameterId: 'pan' });
        setLiveLanes([lane('lane-device', { parameterId: 'drive' })]);

        expect(applyTrackMixerAutomationLaneTransition('track-1', [], [gainLane, panLane])).toBe(true);
        expect(liveLaneIds()).toEqual(['lane-device', 'lane-gain', 'lane-pan']);
    });

    it('rejects before mutating when live track-level mixer lanes disagree with expectedLanes', () => {
        const liveGain = lane('lane-gain', { parameterId: 'gain' });
        setLiveLanes([liveGain]);

        expect(applyTrackMixerAutomationLaneTransition('track-1', [], [lane('lane-pan', { parameterId: 'pan' })])).toBe(
            false
        );
        expect(liveLaneIds()).toEqual(['lane-gain']);
    });

    it('rejects before mutating when a replacement lane id collides with an unrelated live lane', () => {
        const colliding = lane('lane-shared', { trackId: 'track-2', parameterId: 'drive' });
        setLiveLanes([colliding]);

        expect(
            applyTrackMixerAutomationLaneTransition('track-1', [], [lane('lane-shared', { parameterId: 'gain' })])
        ).toBe(false);
        expect(liveLaneIds()).toEqual(['lane-shared']);
    });

    it('removes nothing when replacement lanes fail store restoration', () => {
        const before = lane('lane-gain', { parameterId: 'gain' });
        const unrestorable = lane('lane-pan', { parameterId: 'pan' }, [
            { id: 'p2', beat: 8, value: 0.25, curve: 'linear', tension: 0 },
            { id: 'p1', beat: 0, value: 0.5, curve: 'linear', tension: 0 },
        ]);
        setLiveLanes([before]);

        expect(applyTrackMixerAutomationLaneTransition('track-1', [before], [unrestorable])).toBe(false);
        expect(liveLaneIds()).toEqual(['lane-gain']);
    });
});

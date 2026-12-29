import { beforeEach, describe, expect, it } from 'vitest';

import { createAutomationLane } from '../../../models/Automation';
import { automationStore, is_exact_automation_lane } from '../../../stores/automationStore';
import { cloneTrackAutomationLanes } from '../cloneTrackAutomationLanes';

describe('cloneTrackAutomationLanes', () => {
    beforeEach(() => {
        automationStore.set({ lanes: [] });
    });

    it('clones track-level lanes onto targetTrackId with fresh ids, deep-copied points/objects, and no clipId own property', () => {
        const source = createAutomationLane('track-1', 'gain', 'Gain', 0, 2);
        source.points = [
            {
                beat: 0,
                value: 0.4,
                curve: 'bezier',
                tension: 0,
                cp1: { x: 0.25, y: 0.2 },
                cp2: { x: 0.75, y: 0.8 },
            },
        ];
        source.objects = [
            {
                id: 'obj-1',
                laneId: source.id,
                startBeat: 0,
                endBeat: 4,
                name: 'Obj',
                points: [{ beat: 1, value: 0.6, curve: 'linear', tension: 0 }],
                overrides: { locked: true },
            },
        ];
        automationStore.set({ lanes: [source] });

        const cloned = cloneTrackAutomationLanes([source], 'track-2');

        expect(cloned).toHaveLength(1);
        const copy = cloned[0]!;
        expect(copy.id).not.toBe(source.id);
        expect(copy.trackId).toBe('track-2');
        expect(Object.hasOwn(copy, 'clipId')).toBe(false);
        expect(is_exact_automation_lane(copy)).toBe(true);

        // Mutating the clone's points/objects must not affect the source.
        copy.points[0]!.cp1!.x = 0.99;
        copy.objects[0]!.points[0]!.value = 0.11;
        copy.objects[0]!.overrides!.locked = false;
        expect(source.points[0]!.cp1!.x).toBe(0.25);
        expect(source.objects[0]!.points[0]!.value).toBe(0.6);
        expect(source.objects[0]!.overrides!.locked).toBe(true);
        expect(copy.objects[0]!.laneId).toBe(copy.id);

        expect(automationStore.value?.lanes).toHaveLength(2);
        expect(automationStore.value?.lanes[1]).toBe(copy);
    });

    it('returns an empty array without mutating store when given no lanes or when store is unloaded', () => {
        expect(cloneTrackAutomationLanes([], 'track-2')).toEqual([]);
        expect(automationStore.value?.lanes).toEqual([]);

        automationStore.set(null);
        const source = createAutomationLane('track-1', 'gain', 'Gain');
        expect(cloneTrackAutomationLanes([source], 'track-2')).toEqual([]);
        expect(automationStore.value).toBeNull();
    });
});

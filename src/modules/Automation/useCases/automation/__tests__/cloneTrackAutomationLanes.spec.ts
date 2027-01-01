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
                id: 'plain-point',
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
        expect(copy.points[0]?.id).toBe('plain-point');
        expect(copy.objects[0]?.id).toBe('obj-1');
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

    it('remints comp-bearing Gain identities coherently while preserving idless points and source geometry', () => {
        const source = createAutomationLane('track-1', 'gain', 'Gain', 0, 2);
        source.points = [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { id: 'captured-0', beat: 2, value: 0.4, curve: 'linear', tension: 0 },
            { id: 'captured-1', beat: 8, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.2, curve: 'linear', tension: 0 },
        ];
        source.trimPoints = [{ id: 'trim-point', beat: 2, value: 0.1, curve: 'linear', tension: 0 }];
        source.ghostPoints = [{ id: 'ghost-point', beat: 2, value: 0.9, curve: 'linear', tension: 0 }];
        source.objects = [
            {
                id: 'owned-object',
                laneId: source.id,
                startBeat: 2,
                endBeat: 8,
                points: [{ id: 'object-point', beat: 4, value: 0.8, curve: 'linear', tension: 0 }],
                poolId: 'shared-pool',
                name: 'Bounded curve',
            },
        ];
        source.writePassComp = {
            editId: 'captured-pass',
            editPoints: structuredClone(source.points.slice(1, 3)),
            passes: [
                {
                    id: 'captured-pass',
                    kind: 'recorded',
                    startBeat: 2,
                    endBeat: 8,
                    points: structuredClone(source.points),
                },
            ],
            selection: [{ passId: 'captured-pass', startBeat: 2, endBeat: 8 }],
        };
        const before = structuredClone(source);
        automationStore.set({ lanes: [source] });
        const [copy] = cloneTrackAutomationLanes([source], 'track-2');
        const comp = copy?.writePassComp;
        const pass = comp?.passes[0];
        if (!copy || !comp || !pass) {
            throw new Error('Expected the cloned Gain comp.');
        }
        expect(is_exact_automation_lane(copy)).toBe(true);
        expect(source).toEqual(before);
        expect(copy.points.map((point) => point.id !== undefined)).toEqual([false, true, true, false]);
        expect(copy.points[1]?.id).not.toBe('captured-0');
        expect(copy.points[2]?.id).not.toBe('captured-1');
        expect(pass.id).not.toBe('captured-pass');
        expect(comp).toEqual({
            editId: pass.id,
            editPoints: copy.points.slice(1, 3),
            passes: [{ ...before.writePassComp!.passes[0], id: pass.id, points: copy.points }],
            selection: [{ passId: pass.id, startBeat: 2, endBeat: 8 }],
        });
        expect(copy.trimPoints?.[0]?.id).toEqual(expect.any(String));
        expect(copy.ghostPoints?.[0]?.id).toEqual(expect.any(String));
        expect(copy.trimPoints?.[0]?.id).not.toBe('trim-point');
        expect(copy.ghostPoints?.[0]?.id).not.toBe('ghost-point');
        expect(copy.trimPoints).toEqual([{ ...source.trimPoints[0], id: copy.trimPoints?.[0]?.id }]);
        expect(copy.ghostPoints).toEqual([{ ...source.ghostPoints[0], id: copy.ghostPoints?.[0]?.id }]);
        expect(copy.objects[0]?.id).not.toBe('owned-object');
        expect(copy.objects[0]?.points[0]?.id).toEqual(expect.any(String));
        expect(copy.objects[0]?.points[0]?.id).not.toBe('object-point');
        expect(copy.objects[0]).toEqual({
            ...source.objects[0],
            id: copy.objects[0]?.id,
            laneId: copy.id,
            points: [{ ...source.objects[0]!.points[0], id: copy.objects[0]?.points[0]?.id }],
        });
        copy.points[1]!.value = 0.99;
        expect(comp.passes[0]?.points[1]?.value).toBe(0.4);
        expect(source).toEqual(before);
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

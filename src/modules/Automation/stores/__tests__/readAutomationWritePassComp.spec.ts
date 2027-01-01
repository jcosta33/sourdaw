import { change, clone, from, getConflicts, getObjectId, load, merge, save } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { reconcileCrdtSlot } from '#/infra/store/storage/reconcileCrdtSlot';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import {
    type AutomationLane,
    type AutomationPoint,
    type AutomationWritePassComp,
    createAutomationLaneWithId,
} from '../../models/Automation';
import { sampleStoredLaneCurve } from '../../services/sampleStoredLaneCurve';
import { is_exact_automation_point } from '../automationStore';
import { createAutomationWritePassStorageHooks } from '../createAutomationWritePassStorageHooks';
import { readAutomationWritePassComp } from '../readAutomationWritePassComp';

function point(beat: number, value: number, id?: string): AutomationPoint {
    const result: AutomationPoint = { beat, value, curve: 'linear', tension: 0 };
    if (id !== undefined) {
        result.id = id;
    }
    return result;
}

function comp(id: string, value: number): AutomationWritePassComp {
    const points = [point(2, value, `auto-point-${id}-0`), point(8, value, `auto-point-${id}-1`)];
    return {
        editId: id,
        editPoints: points,
        passes: [{ id, kind: 'recorded', startBeat: 2, endBeat: 8, points }],
        selection: [{ passId: id, startBeat: 2, endBeat: 8 }],
    };
}

function lane(): AutomationLane {
    const created = createAutomationLaneWithId({
        id: 'gain',
        trackId: 'track',
        parameterId: 'gain',
        parameterName: 'Gain',
    });
    created.points = [point(0, 0.2), point(12, 0.8)];
    return created;
}

const hooks = createAutomationWritePassStorageHooks(is_exact_automation_point).options;

function apply(
    document: Record<string, unknown>,
    value: { lanes: AutomationLane[] },
    baseValue: { lanes: AutomationLane[] }
): void {
    const mutation = hooks.mutateCrdtWithMetadata;
    if (!mutation || typeof mutation === 'function') {
        throw new Error('Expected the Automation compound-state mutation hook.');
    }
    mutation.withoutDecodedAuthority({
        doc: document,
        key: 'automation',
        value,
        baseValue,
        metadata: null,
        reconcile(next, base) {
            reconcileCrdtSlot({ doc: document, key: 'automation', value: next, baseValue: base });
        },
    });
}

describe('recorded automation source conflicts', () => {
    it.each(['source', 'evidence'] as const)('rejects duplicate point identities in a losing %s snapshot', (target) => {
        const original = lane();
        const base = from({ automation: { lanes: [original] } });
        const valid = comp('valid', 0.4);
        const invalid = comp('invalid', 0.7);
        invalid.editPoints = structuredClone(invalid.editPoints);
        const points = target === 'source' ? invalid.passes[0]!.points : invalid.editPoints;
        points[0]!.id = 'repeated-snapshot-point';
        points[1]!.id = 'repeated-snapshot-point';
        const left = change(clone(base, { actor: 'ff'.repeat(16) }), (document) => {
            document.automation.lanes[0]!.writePassComp = valid;
        });
        const right = change(clone(base, { actor: '11'.repeat(16) }), (document) => {
            document.automation.lanes[0]!.writePassComp = invalid;
        });
        const merged = load<typeof base>(save(merge(left, right)));
        const raw = merged.automation.lanes[0]!;
        expect(raw.writePassComp?.editId).toBe('valid');
        expect(Object.keys(getConflicts(raw, 'writePassComp') ?? {})).toHaveLength(2);
        expect(() => readAutomationWritePassComp(raw, is_exact_automation_point)).toThrow('invalid source data');
    });

    it('captures only the explicit recorder intent and refuses a raw same-lane divergence', () => {
        const configured = createAutomationWritePassStorageHooks(is_exact_automation_point);
        const metadataHooks = configured.options.writeMetadata;
        const validate = configured.options.validateBeforeMutation;
        if (!metadataHooks || metadataHooks.captureMode !== 'operation' || !validate) {
            throw new Error('Expected the explicit recorder intent boundary.');
        }
        expect(metadataHooks.capture({ operation: 'set' })).toBeNull();
        const original = lane();
        const captured = comp('capture', 0.4);
        const after = { ...original, points: captured.editPoints, writePassComp: captured };
        const base = from({ automation: { lanes: [original] } });
        const pin = {
            laneId: original.id,
            rootIdentity: captureProjectRootIdentity(),
            laneObjectId: getObjectId(base.automation.lanes[0]!),
        };
        let metadata: ReturnType<typeof metadataHooks.capture> = null;
        configured.withRecordingWrite({ before: original, after, pin }, () => {
            metadata = metadataHooks.capture({ operation: 'set' });
        });
        expect(metadata).not.toBeNull();
        expect(metadataHooks.capture({ operation: 'set' })).toBeNull();
        expect(() => validate({ doc: base, key: 'automation', metadata })).not.toThrow();
        const peer = change(base, (document) => {
            document.automation.lanes[0]!.points[0]!.value = 0.9;
        });
        expect(() => validate({ doc: peer, key: 'automation', metadata })).toThrow('changed before publication');
        expect(peer.automation.lanes[0]!.points[0]!.value).toBe(0.9);
    });

    it('retains both first-capture sources after merge and reopen, with only the materialized winner selected', () => {
        const original = lane();
        const base = from({ automation: { lanes: [original] } });
        const leftComp = comp('left', 0.4);
        const rightComp = comp('right', 0.7);
        const capture = (source: AutomationWritePassComp) =>
            change(clone(base), (document) => {
                const captured = {
                    ...original,
                    points: [original.points[0]!, ...source.editPoints, original.points[1]!],
                    writePassComp: source,
                };
                apply(document, { lanes: [captured] }, { lanes: [original] });
            });
        const merged = merge(capture(leftComp), capture(rightComp));
        const reopened = load<typeof merged>(save(merged));
        const raw = reopened.automation.lanes[0]!;
        const rawPoints = raw.points;
        const projected = readAutomationWritePassComp(raw, is_exact_automation_point);

        expect(Object.keys(getConflicts(raw, 'writePassComp') ?? {})).toHaveLength(2);
        expect(projected?.passes.map((pass) => pass.id)).toEqual(['left', 'right']);
        const winner = rawPoints.some((entry) => entry.id === 'auto-point-left-0') ? 'left' : 'right';
        expect(projected?.selection).toEqual([{ passId: winner, startBeat: 2, endBeat: 8 }]);
        expect(sampleStoredLaneCurve(rawPoints, 0, 4)).toBe(winner === 'left' ? 0.4 : 0.7);
        expect(raw.points).toEqual(rawPoints);
        expect(Object.keys(getConflicts(raw, 'writePassComp') ?? {})).toHaveLength(2);
    });

    it('keeps both sources without a selected highlight when both operation witnesses survive', () => {
        const original = lane();
        const base = from({ automation: { lanes: [original] } });
        const leftComp = comp('left', 0.4);
        const rightComp = comp('right', 0.7);
        const left = change(clone(base), (document) => {
            document.automation.lanes[0]!.writePassComp = leftComp;
        });
        const right = change(clone(base), (document) => {
            document.automation.lanes[0]!.writePassComp = rightComp;
        });
        const merged = merge(left, right);
        const ambiguous = change(merged, (document) => {
            document.automation.lanes[0]!.points = [...leftComp.editPoints, ...rightComp.editPoints].sort(
                (a, b) => a.beat - b.beat
            );
        });
        const reopened = load<typeof ambiguous>(save(ambiguous));
        const projected = readAutomationWritePassComp(reopened.automation.lanes[0]!, is_exact_automation_point);

        expect(projected?.passes.map((pass) => pass.id)).toEqual(['left', 'right']);
        expect(projected?.selection).toEqual([]);
    });

    it('preserves conflicting sources across an ordinary point edit and settles only a compound write', () => {
        const original = lane();
        const base = from({ automation: { lanes: [original] } });
        const leftComp = comp('left', 0.4);
        const rightComp = comp('right', 0.7);
        const left = change(clone(base), (document) => {
            document.automation.lanes[0]!.writePassComp = leftComp;
        });
        const right = change(clone(base), (document) => {
            document.automation.lanes[0]!.writePassComp = rightComp;
        });
        const merged = merge(left, right);
        const raw = merged.automation.lanes[0]!;
        const projected = { ...original, writePassComp: readAutomationWritePassComp(raw, is_exact_automation_point) };
        const edited = change(merged, (document) => {
            apply(
                document,
                { lanes: [{ ...projected, points: [point(0, 0.3), point(12, 0.9)] }] },
                { lanes: [projected] }
            );
        });
        expect(Object.keys(getConflicts(edited.automation.lanes[0]!, 'writePassComp') ?? {})).toHaveLength(2);
        const editedComp = readAutomationWritePassComp(edited.automation.lanes[0]!, is_exact_automation_point);
        expect(editedComp?.passes).toHaveLength(2);

        const chosen = comp('choose', 0.4);
        chosen.passes = projected.writePassComp!.passes;
        chosen.selection = [{ passId: 'left', startBeat: 2, endBeat: 8 }];
        const settled = change(edited, (document) => {
            apply(document, { lanes: [{ ...projected, writePassComp: chosen }] }, { lanes: [projected] });
        });
        expect(getConflicts(settled.automation.lanes[0]!, 'writePassComp')).toBeUndefined();
        const settledComp = readAutomationWritePassComp(settled.automation.lanes[0]!, is_exact_automation_point);
        expect(settledComp?.passes).toHaveLength(2);
    });

    it('keeps an independent new source when a shared source has a competing time placement', () => {
        const original = lane();
        original.writePassComp = comp('shared', 0.5);
        original.points = original.writePassComp.editPoints;
        const base = from({ automation: { lanes: [original] } });
        const shifted = structuredClone(original.writePassComp);
        shifted.passes = shifted.passes.map((pass) => ({
            ...pass,
            startBeat: 4,
            endBeat: 10,
            points: pass.points.map((entry) => ({ ...entry, beat: entry.beat + 2 })),
        }));
        shifted.selection = [{ passId: 'shared', startBeat: 4, endBeat: 10 }];
        shifted.editPoints = shifted.editPoints.map((entry) => ({ ...entry, beat: entry.beat + 2 }));
        const added = comp('new', 0.8);
        added.passes.unshift(original.writePassComp.passes[0]!);
        const left = change(clone(base), (document) => {
            apply(
                document,
                { lanes: [{ ...original, points: shifted.editPoints, writePassComp: shifted }] },
                { lanes: [original] }
            );
        });
        const right = change(clone(base), (document) => {
            apply(
                document,
                { lanes: [{ ...original, points: added.editPoints, writePassComp: added }] },
                { lanes: [original] }
            );
        });
        const reopened = load<typeof base>(save(merge(left, right)));
        const projected = readAutomationWritePassComp(reopened.automation.lanes[0]!, is_exact_automation_point);

        expect(projected?.passes.map((pass) => pass.id)).toEqual(['new', 'shared']);
        expect(reopened.automation.lanes[0]!.points).not.toHaveLength(0);
    });

    it.each(['reordered-jump', 'peer-interior', 'shared-witness'] as const)(
        'does not attribute selection from an ambiguous %s witness',
        (caseName) => {
            const original = lane();
            const base = from({ automation: { lanes: [original] } });
            const leftComp = comp('left', 0.4);
            leftComp.editPoints.splice(1, 0, point(2, 0.8, 'auto-point-left-jump'));
            leftComp.passes[0]!.points = leftComp.editPoints;
            const rightComp = comp('right', 0.7);
            if (caseName === 'shared-witness') {
                rightComp.editId = leftComp.editId;
                rightComp.editPoints = structuredClone(leftComp.editPoints);
            }
            const left = change(clone(base), (document) => {
                document.automation.lanes[0]!.writePassComp = leftComp;
            });
            const right = change(clone(base), (document) => {
                document.automation.lanes[0]!.writePassComp = rightComp;
            });
            const merged = change(merge(left, right), (document) => {
                const points = structuredClone(leftComp.editPoints);
                if (caseName === 'reordered-jump') {
                    [points[0], points[1]] = [points[1]!, points[0]!];
                } else if (caseName === 'peer-interior') {
                    points.splice(2, 0, point(5, 0.1, 'peer-point'));
                }
                document.automation.lanes[0]!.points = points;
            });
            const projected = readAutomationWritePassComp(merged.automation.lanes[0]!, is_exact_automation_point);
            expect(projected?.selection).toEqual([]);
            expect(projected?.passes).toHaveLength(2);
        }
    );
});

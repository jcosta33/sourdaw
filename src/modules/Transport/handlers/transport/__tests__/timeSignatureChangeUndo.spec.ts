import { beforeEach, describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { timeSignatureChangesEqual } from '../../../models/TimeSignatureChangeEdits';
import { type TimeSignatureChange } from '../../../models/TimeSignatureMap';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { transportStore } from '../../../stores/transportStore';
import { handleAddTimeSignatureChange } from '../handleAddTimeSignatureChange';
import { handleRemoveTimeSignatureChange } from '../handleRemoveTimeSignatureChange';
import { handleRestoreTimeSignatureChanges } from '../handleRestoreTimeSignatureChanges';
import { isTimeSignatureChangeSessionEntry } from '../isTimeSignatureChangeSessionEntry';

type AddAction = Extract<AppAction, { type: 'addTimeSignatureChange' }>;
type RemoveAction = Extract<AppAction, { type: 'removeTimeSignatureChange' }>;

function add(beat: number, numerator: number, denominator: number): AddAction {
    return { type: 'addTimeSignatureChange', payload: { beat, numerator, denominator } };
}

function remove(beat: number): RemoveAction {
    return { type: 'removeTimeSignatureChange', payload: { beat } };
}

function liveChanges(): TimeSignatureChange[] {
    return timeSignatureMapStore.value?.changes ?? [];
}

function reasonOf(action: AddAction | RemoveAction): string | null {
    const context = { actions: [action], actionIndex: 0 };
    if (action.type === 'addTimeSignatureChange') {
        return handleAddTimeSignatureChange.validationRefusalReason?.(action, context) ?? null;
    }
    return handleRemoveTimeSignatureChange.validationRefusalReason?.(action, context) ?? null;
}

describe('time signature change undo and refusal', () => {
    beforeEach(() => {
        timeSignatureMapStore.set({ changes: [] });
        transportStore.set({ ...transportStore.value!, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
    });

    it.each([
        ['a numerator of 0', add(16, 0, 4), 'numerator'],
        ['a numerator of 33', add(16, 33, 4), 'numerator'],
        ['a fractional numerator', add(16, 3.5, 4), 'numerator'],
        ['a denominator of 3', add(16, 3, 3), 'denominator'],
        ['a change at beat 0', add(0, 3, 4), 'setTimeSignature'],
        ['a change off the bar line', add(17, 3, 4), 'not the start of a bar'],
        ['the meter already in force', add(16, 4, 4), 'already'],
        ['removing a change that does not exist', remove(16), 'no meter change'],
        ['removing the initial meter', remove(0), 'cannot be removed'],
    ])('refuses %s', (_name, action, fragment) => {
        expect(reasonOf(action)).toContain(fragment);
    });

    it('admits a change on a bar line and a removal of it', () => {
        expect(reasonOf(add(16, 3, 4))).toBeNull();
        timeSignatureMapStore.set({ changes: [{ id: 'ts-16', beat: 16, numerator: 3, denominator: 4 }] });
        expect(reasonOf(remove(16))).toBeNull();
    });

    it('records an exact conditional undo and redo that restore the whole list', async () => {
        const forward = add(16, 3, 4);
        const description = handleAddTimeSignatureChange.describe(forward, { actions: [forward], actionIndex: 0 });
        const { inverseAction, redoAction } = description;
        if (
            inverseAction?.type !== 'restoreTimeSignatureChanges' ||
            redoAction?.type !== 'restoreTimeSignatureChanges'
        ) {
            throw new Error('Expected a restore inverse and redo');
        }

        await handleAddTimeSignatureChange.execute(forward);
        expect(liveChanges()).toEqual([{ id: 'ts-16', beat: 16, numerator: 3, denominator: 4 }]);

        expect(await handleRestoreTimeSignatureChanges.execute(inverseAction)).toEqual({ status: 'written' });
        expect(liveChanges()).toEqual([]);

        expect(await handleRestoreTimeSignatureChanges.execute(redoAction)).toEqual({ status: 'written' });
        expect(timeSignatureChangesEqual(liveChanges(), inverseAction.payload.expected)).toBe(true);
    });

    it('conflicts rather than overwrite a list edited since', async () => {
        const forward = add(16, 3, 4);
        const { inverseAction } = handleAddTimeSignatureChange.describe(forward, {
            actions: [forward],
            actionIndex: 0,
        });
        await handleAddTimeSignatureChange.execute(forward);
        await handleAddTimeSignatureChange.execute(add(32, 6, 8));

        if (inverseAction?.type !== 'restoreTimeSignatureChanges') {
            throw new Error('Expected a restore inverse');
        }
        expect(await handleRestoreTimeSignatureChanges.execute(inverseAction)).toEqual({ status: 'conflict' });
        expect(liveChanges()).toHaveLength(2);
    });

    it('plans a second change of one batch from the list the first leaves, so one undo returns the original', () => {
        const first = add(16, 3, 4);
        const second = add(32, 6, 8);
        const batch = [first, second];
        const firstDescription = handleAddTimeSignatureChange.describe(first, { actions: batch, actionIndex: 0 });
        const secondDescription = handleAddTimeSignatureChange.describe(second, { actions: batch, actionIndex: 1 });

        if (
            firstDescription.inverseAction?.type !== 'restoreTimeSignatureChanges' ||
            secondDescription.inverseAction?.type !== 'restoreTimeSignatureChanges'
        ) {
            throw new Error('Expected restore inverses');
        }
        expect(secondDescription.inverseAction.payload.replacement).toEqual(
            firstDescription.inverseAction.payload.expected
        );
        expect(secondDescription.inverseAction.payload.expected).toHaveLength(2);
    });

    it('refuses a saved edit whose redo expects the very list it replaces, since an edit that changed nothing records no restore', () => {
        const list = [{ id: 'ts-16', beat: 16, numerator: 3, denominator: 4 }];
        const restore: AppAction = {
            type: 'restoreTimeSignatureChanges',
            payload: { expected: list, replacement: list },
        };

        expect(
            isTimeSignatureChangeSessionEntry({ action: add(16, 3, 4), inverseAction: restore, redoAction: restore })
        ).toBe(false);
    });

    it.each([
        ['a negative beat, numerator and denominator outside the law', add(-1, 99, 3)],
        ['a negative beat alone', add(-1, 3, 4)],
        ['a numerator of 33', add(16, 33, 4)],
        ['a fractional numerator', add(16, 3.5, 4)],
        ['a denominator of 3', add(16, 3, 3)],
        ['a change at the project start', add(0, 3, 4)],
        ['a non-finite beat', add(Number.NaN, 3, 4)],
        ['a removal at a negative beat', remove(-4)],
        ['a removal at the project start', remove(0)],
    ])('refuses a saved edit with no undo that carries %s', (_name, action) => {
        expect(isTimeSignatureChangeSessionEntry({ action, inverseAction: null })).toBe(false);
    });

    it.each([
        ['an addition', add(16, 3, 4)],
        ['a removal', remove(16)],
    ])('admits a saved %s with no undo when its payload is one the handler admits', (_name, action) => {
        expect(isTimeSignatureChangeSessionEntry({ action, inverseAction: null })).toBe(true);
    });

    it('validates a saved entry only when its undo and redo are the two directions of this edit', () => {
        const forward = add(16, 3, 4);
        const { inverseAction, redoAction } = handleAddTimeSignatureChange.describe(forward, {
            actions: [forward],
            actionIndex: 0,
        });
        if (!inverseAction || !redoAction) {
            throw new Error('Expected an inverse and a redo');
        }
        expect(isTimeSignatureChangeSessionEntry({ action: forward, inverseAction, redoAction })).toBe(true);
        expect(isTimeSignatureChangeSessionEntry({ action: add(16, 6, 8), inverseAction, redoAction })).toBe(false);
        expect(isTimeSignatureChangeSessionEntry({ action: forward, inverseAction, redoAction: inverseAction })).toBe(
            false
        );
    });

    it('mints a distinct id when a moved change already occupies the beat-derived id', async () => {
        timeSignatureMapStore.set({ changes: [{ id: 'ts-32', beat: 40, numerator: 3, denominator: 4 }] });
        const forward = add(32, 5, 4);
        const description = handleAddTimeSignatureChange.describe(forward, { actions: [forward], actionIndex: 0 });
        const { inverseAction, redoAction } = description;
        if (
            inverseAction?.type !== 'restoreTimeSignatureChanges' ||
            redoAction?.type !== 'restoreTimeSignatureChanges'
        ) {
            throw new Error('Expected a restore inverse and redo');
        }

        expect(isTimeSignatureChangeSessionEntry({ action: forward, inverseAction, redoAction })).toBe(true);

        await handleAddTimeSignatureChange.execute(forward);
        expect(liveChanges()).toEqual([
            { id: 'ts-32-2', beat: 32, numerator: 5, denominator: 4 },
            { id: 'ts-32', beat: 40, numerator: 3, denominator: 4 },
        ]);
        expect(new Set(liveChanges().map((change) => change.id)).size).toBe(2);

        expect(await handleRestoreTimeSignatureChanges.execute(inverseAction)).toEqual({ status: 'written' });
        expect(liveChanges()).toEqual([{ id: 'ts-32', beat: 40, numerator: 3, denominator: 4 }]);

        expect(await handleRestoreTimeSignatureChanges.execute(redoAction)).toEqual({ status: 'written' });
        expect(timeSignatureChangesEqual(liveChanges(), inverseAction.payload.expected)).toBe(true);
    });

    it('skips used suffixed ids on repeated collisions and preserves the id when updating in place', async () => {
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-32-2', beat: 40, numerator: 3, denominator: 4 },
                { id: 'ts-32', beat: 48, numerator: 6, denominator: 8 },
            ],
        });

        await handleAddTimeSignatureChange.execute(add(32, 5, 4));
        expect(liveChanges()).toEqual([
            { id: 'ts-32-3', beat: 32, numerator: 5, denominator: 4 },
            { id: 'ts-32-2', beat: 40, numerator: 3, denominator: 4 },
            { id: 'ts-32', beat: 48, numerator: 6, denominator: 8 },
        ]);
        expect(new Set(liveChanges().map((change) => change.id)).size).toBe(3);

        await handleAddTimeSignatureChange.execute(add(32, 7, 8));
        expect(liveChanges()).toEqual([
            { id: 'ts-32-3', beat: 32, numerator: 7, denominator: 8 },
            { id: 'ts-32-2', beat: 40, numerator: 3, denominator: 4 },
            { id: 'ts-32', beat: 48, numerator: 6, denominator: 8 },
        ]);
    });
});

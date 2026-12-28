import { describe, expect, it, vi } from 'vitest';

import { createExpectedValueHandler } from '../createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '../createExpectedValueSessionEntryValidator';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '../handlerContract';

const context: HandlerValidationContext = { actions: [], actionIndex: 0 };

type Boxed = { readonly text: string };

function boxText(text: string | undefined): Boxed | undefined {
    if (text === undefined) {
        return undefined;
    }
    return { text };
}

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    return { action, inverseAction, redoAction };
}

function entryFromDescribe(action: AppAction, description: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: description.inverseAction ?? null,
        redoAction: description.redoAction,
    };
}

function readMuteLeg(action: AppAction | null | undefined) {
    if (action === null || action === undefined || action.type !== 'muteClip') {
        return null;
    }
    const { clipId, muted, expectedMuted } = action.payload;
    return { target: clipId, value: muted, expected: expectedMuted };
}

function readRenameLeg(action: AppAction | null | undefined) {
    if (action === null || action === undefined || action.type !== 'renameClip') {
        return null;
    }
    const { clipId, name, expectedName } = action.payload;
    return { target: clipId, value: name, expected: expectedName };
}

function readBoxedRenameLeg(action: AppAction | null | undefined) {
    const leg = readRenameLeg(action);
    if (leg === null) {
        return null;
    }
    return { target: leg.target, value: { text: leg.value }, expected: boxText(leg.expected) };
}

function buildMuteHandler(validateSessionEntry?: (entry: HandlerSessionActionEntry) => boolean) {
    const stored = new Map<string, boolean>([
        ['c1', false],
        ['c2', true],
    ]);
    return createExpectedValueHandler<'muteClip', boolean>({
        label: () => 'Mute',
        requested: (action) => action.payload.muted,
        expected: (action) => action.payload.expectedMuted,
        read: (action) => stored.get(action.payload.clipId),
        withExpected: (action, muted, expectedMuted) => ({
            type: 'muteClip',
            payload: { clipId: action.payload.clipId, muted, expectedMuted },
        }),
        write: (action) => {
            stored.set(action.payload.clipId, action.payload.muted);
            return { status: 'written' };
        },
        validateSessionEntry,
    });
}

function sampleMuteLegs() {
    const action: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
    const inverse: AppAction = {
        type: 'muteClip',
        payload: { clipId: 'c1', muted: false, expectedMuted: true },
    };
    const redo: AppAction = {
        type: 'muteClip',
        payload: { clipId: 'c1', muted: true, expectedMuted: false },
    };
    return { action, inverse, redo };
}

describe('createExpectedValueHandler validateSessionEntry pass-through', () => {
    it('leaves validateSessionEntry undefined by default', () => {
        const handler = buildMuteHandler();
        expect(handler.validateSessionEntry).toBeUndefined();
    });

    it('forwards a configured validateSessionEntry to the handler', () => {
        const custom = vi.fn<(entry: HandlerSessionActionEntry) => boolean>(() => true);
        const handler = buildMuteHandler(custom);
        const { action, inverse, redo } = sampleMuteLegs();
        const entry = makeEntry(action, inverse, redo);
        const verdict = handler.validateSessionEntry?.(entry);
        expect(handler.validateSessionEntry).toBe(custom);
        expect(verdict).toBe(true);
        expect(custom).toHaveBeenCalledWith(entry);
    });
});

describe('createExpectedValueSessionEntryValidator helper', () => {
    it('accepts genuine describe round-trips for guarded, unguarded, and absent-target writes', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const handler = buildMuteHandler(validate);
        const unguarded: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        const guarded: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true, expectedMuted: false } };
        const missing: AppAction = { type: 'muteClip', payload: { clipId: 'missing', muted: true } };
        const entries = [unguarded, guarded, missing].map((action) =>
            entryFromDescribe(action, handler.describe(action, context))
        );
        expect(entries[2]?.inverseAction).toBeNull();
        expect(entries.map((entry) => validate(entry))).toEqual([true, true, true]);
    });

    it('accepts a null inverse only when the redo is also absent', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, redo } = sampleMuteLegs();
        expect(validate(makeEntry(action, null, undefined))).toBe(true);
        expect(validate(makeEntry(action, null, redo))).toBe(false);
    });

    it('rejects an inverse without a redo leg', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, inverse } = sampleMuteLegs();
        expect(validate(makeEntry(action, inverse, undefined))).toBe(false);
    });

    it('rejects foreign forward, inverse, or redo action types', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, inverse, redo } = sampleMuteLegs();
        const foreignForward: AppAction = { type: 'lockClip', payload: { clipId: 'c1', locked: true } };
        const foreignInverse: AppAction = {
            type: 'lockClip',
            payload: { clipId: 'c1', locked: false, expectedLocked: true },
        };
        const foreignRedo: AppAction = { type: 'setClipColor', payload: { clipId: 'c1', color: '#123456' } };
        const candidates = [
            makeEntry(foreignForward, inverse, redo),
            makeEntry(action, foreignInverse, redo),
            makeEntry(action, inverse, foreignRedo),
        ];
        expect(candidates.map((entry) => validate(entry))).toEqual([false, false, false]);
    });

    it('rejects cross-target inverse and redo legs', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, inverse, redo } = sampleMuteLegs();
        const otherInverse: AppAction = {
            type: 'muteClip',
            payload: { clipId: 'c2', muted: false, expectedMuted: true },
        };
        const otherRedo: AppAction = {
            type: 'muteClip',
            payload: { clipId: 'c2', muted: true, expectedMuted: false },
        };
        expect(validate(makeEntry(action, otherInverse, redo))).toBe(false);
        expect(validate(makeEntry(action, inverse, otherRedo))).toBe(false);
    });

    it('rejects inverse or redo legs missing their expected guard', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, inverse, redo } = sampleMuteLegs();
        const unguardedInverse: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: false } };
        const unguardedRedo: AppAction = { type: 'muteClip', payload: { clipId: 'c1', muted: true } };
        expect(validate(makeEntry(action, unguardedInverse, redo))).toBe(false);
        expect(validate(makeEntry(action, inverse, unguardedRedo))).toBe(false);
    });

    it('rejects mismatched written values and broken restore chains', () => {
        const validate = createExpectedValueSessionEntryValidator<string, boolean>({ readLeg: readMuteLeg });
        const { action, inverse, redo } = sampleMuteLegs();
        const wrongInverseGuard: AppAction = {
            type: 'muteClip',
            payload: { clipId: 'c1', muted: false, expectedMuted: false },
        };
        const wrongRedoValue: AppAction = {
            type: 'muteClip',
            payload: { clipId: 'c1', muted: false, expectedMuted: false },
        };
        const brokenChainRedo: AppAction = {
            type: 'muteClip',
            payload: { clipId: 'c1', muted: true, expectedMuted: true },
        };
        expect(validate(makeEntry(action, wrongInverseGuard, redo))).toBe(false);
        expect(validate(makeEntry(action, inverse, wrongRedoValue))).toBe(false);
        expect(validate(makeEntry(action, inverse, brokenChainRedo))).toBe(false);
    });

    it('applies custom normalizeWritten before comparing written and guarded values', () => {
        const forward: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: '  New  ' } };
        const inverse: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'Old', expectedName: 'New' },
        };
        const redo: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'New', expectedName: 'Old' },
        };
        const raw = createExpectedValueSessionEntryValidator<string, string>({ readLeg: readRenameLeg });
        const normalized = createExpectedValueSessionEntryValidator<string, string>({
            readLeg: readRenameLeg,
            normalizeWritten: (value) => value.trim(),
        });
        expect(raw(makeEntry(forward, inverse, redo))).toBe(false);
        expect(normalized(makeEntry(forward, inverse, redo))).toBe(true);
    });

    it('defaults sameValue to Object.is reference comparison', () => {
        const validate = createExpectedValueSessionEntryValidator<string, Boxed>({ readLeg: readBoxedRenameLeg });
        const action: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } };
        const inverse: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'Old', expectedName: 'New' },
        };
        const redo: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'New', expectedName: 'Old' },
        };
        expect(validate(makeEntry(action, inverse, redo))).toBe(false);
    });

    it('uses a custom sameValue comparator for structural object comparison', () => {
        const validate = createExpectedValueSessionEntryValidator<string, Boxed>({
            readLeg: readBoxedRenameLeg,
            sameValue: (left, right) => left.text === right.text,
        });
        const action: AppAction = { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } };
        const inverse: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'Old', expectedName: 'New' },
        };
        const redo: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'New', expectedName: 'Old' },
        };
        const wrongExpected: AppAction = {
            type: 'renameClip',
            payload: { clipId: 'c1', name: 'Old', expectedName: 'Other' },
        };
        expect(validate(makeEntry(action, inverse, redo))).toBe(true);
        expect(validate(makeEntry(action, wrongExpected, redo))).toBe(false);
    });
});

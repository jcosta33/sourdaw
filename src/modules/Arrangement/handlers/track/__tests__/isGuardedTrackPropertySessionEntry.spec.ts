import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleFoldTrack } from '../foldTrack';
import { handleSetTrackColor } from '../handleSetTrackColor';
import { handleHideTrack } from '../hideTrack';
import { handleMuteTrack } from '../muteTrack';
import { handleRenameTrack } from '../renameTrack';
import { handleReorderTrack } from '../reorderTrack';
import { handleSetAutomationMode } from '../setAutomationMode';
import { handleSetTrackHeight } from '../setTrackHeight';
import { handleSetTrackOutput } from '../setTrackOutput';

type MockTrack = {
    id: string;
    kind: string;
    hidden: boolean;
    collapsed: boolean;
    height: number;
    color: string;
    outputId: string;
    automationMode: 'off' | 'read' | 'touch' | 'latch' | 'write';
    name: string;
    muted: boolean;
};

function makeTrack(overrides: Partial<MockTrack> = {}): MockTrack {
    return {
        id: 't1',
        kind: 'audio',
        hidden: false,
        collapsed: false,
        height: 80,
        color: '#111111',
        outputId: 'master',
        automationMode: 'read',
        name: 'Lead',
        muted: false,
        ...overrides,
    };
}

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => { tracks: MockTrack[] } | null>(() => null),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

function makeDefaultTracks(): MockTrack[] {
    return [
        makeTrack({ id: 't1', kind: 'audio' }),
        makeTrack({ id: 't2', kind: 'audio', name: 'Bass', color: '#222222' }),
        makeTrack({ id: 'folder-1', kind: 'folder', name: 'Drums', collapsed: false }),
        makeTrack({ id: 'master', kind: 'master', name: 'Master', hidden: false }),
        makeTrack({ id: 'vca-1', kind: 'vca', name: 'VCA 1', hidden: false }),
    ];
}

function describeWithContext<TAction extends AppAction>(
    handler: {
        describe: (
            action: TAction,
            context?: { actions: readonly AppAction[]; actionIndex: number }
        ) => { inverseAction?: AppAction | null; redoAction?: AppAction };
    },
    action: TAction
) {
    const desc = handler.describe(action, { actions: [action], actionIndex: 0 });
    return {
        action,
        inverseAction: desc.inverseAction ?? null,
        redoAction: desc.redoAction,
    };
}

const unrelatedAction: AppAction = { type: 'setTrackNotes', payload: { trackId: 't1', notes: 'other' } };

describe('guarded track property session entry validators', () => {
    beforeEach(() => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: makeDefaultTracks() });
    });

    describe('hideTrack (forbidForwardGuard: true)', () => {
        const hide = (
            trackId: string,
            hidden: boolean,
            expectedHidden?: boolean
        ): Extract<AppAction, { type: 'hideTrack' }> => ({
            type: 'hideTrack',
            payload: expectedHidden === undefined ? { trackId, hidden } : { trackId, hidden, expectedHidden },
        });
        const forward = hide('t1', true);
        const inverse = hide('t1', false, true);
        const redo = hide('t1', true, false);

        it('accepts the entry describe produces for a normal track', () => {
            const entry = describeWithContext(handleHideTrack, forward);
            expect(entry.inverseAction).toEqual(inverse);
            expect(entry.redoAction).toEqual(redo);
            expect(handleHideTrack.validateSessionEntry?.(entry)).toBe(true);
        });

        it('accepts showing a master track that was saved hidden', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [makeTrack({ id: 'master', kind: 'master', hidden: true })],
            });
            const entry = describeWithContext(handleHideTrack, hide('master', false));
            expect(entry.inverseAction).toEqual(hide('master', true, false));
            expect(entry.redoAction).toEqual(hide('master', false, true));
            expect(handleHideTrack.validateSessionEntry?.(entry)).toBe(true);
        });

        it('accepts showing a VCA track that was saved hidden', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [makeTrack({ id: 'vca-1', kind: 'vca', hidden: true })],
            });
            const entry = describeWithContext(handleHideTrack, hide('vca-1', false));
            expect(entry.inverseAction).toEqual(hide('vca-1', true, false));
            expect(entry.redoAction).toEqual(hide('vca-1', false, true));
            expect(handleHideTrack.validateSessionEntry?.(entry)).toBe(true);
        });

        it('accepts a null inverse without redo and accepts an entry when the track is no longer present', () => {
            expect(handleHideTrack.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            expect(
                handleHideTrack.validateSessionEntry?.({
                    action: hide('master', true),
                    inverseAction: hide('master', false, true),
                    redoAction: hide('master', true, false),
                })
            ).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['hiding the master track', hide('master', true), hide('master', false, true), hide('master', true, false)],
            ['hiding a VCA track', hide('vca-1', true), hide('vca-1', false, true), hide('vca-1', true, false)],
            ['a guarded forward', hide('t1', true, false), inverse, redo],
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, hide('t1', false), redo],
            ['an unguarded redo', forward, inverse, hide('t1', true)],
            ['a cross-track inverse', forward, hide('t2', false, true), redo],
            ['a cross-track redo', forward, inverse, hide('t2', true, false)],
            ['an inverse expecting the wrong state', forward, hide('t1', false, false), redo],
            ['a redo writing the wrong state', forward, inverse, hide('t1', false, false)],
            ['a redo expecting the wrong state', forward, inverse, hide('t1', true, true)],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a redo of another action type', forward, inverse, unrelatedAction],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleHideTrack.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('foldTrack (forbidForwardGuard: true)', () => {
        const fold = (
            trackId: string,
            folded: boolean,
            expectedFolded?: boolean
        ): Extract<AppAction, { type: 'foldTrack' }> => ({
            type: 'foldTrack',
            payload: expectedFolded === undefined ? { trackId, folded } : { trackId, folded, expectedFolded },
        });
        const forward = fold('folder-1', true);
        const inverse = fold('folder-1', false, true);
        const redo = fold('folder-1', true, false);

        it('accepts the entry describe produces for a folder track', () => {
            const entry = describeWithContext(handleFoldTrack, forward);
            expect(entry.inverseAction).toEqual(inverse);
            expect(entry.redoAction).toEqual(redo);
            expect(handleFoldTrack.validateSessionEntry?.(entry)).toBe(true);
        });

        it('accepts a null inverse without redo and accepts an entry when the track is no longer present', () => {
            expect(handleFoldTrack.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            expect(
                handleFoldTrack.validateSessionEntry?.({
                    action: fold('t1', true),
                    inverseAction: fold('t1', false, true),
                    redoAction: fold('t1', true, false),
                })
            ).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['folding a non-folder track', fold('t1', true), fold('t1', false, true), fold('t1', true, false)],
            ['a guarded forward', fold('folder-1', true, false), inverse, redo],
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, fold('folder-1', false), redo],
            ['an unguarded redo', forward, inverse, fold('folder-1', true)],
            ['a cross-track inverse', forward, fold('t2', false, true), redo],
            ['a cross-track redo', forward, inverse, fold('t2', true, false)],
            ['an inverse expecting the wrong state', forward, fold('folder-1', false, false), redo],
            ['a redo writing the wrong state', forward, inverse, fold('folder-1', false, false)],
            ['a redo expecting the wrong state', forward, inverse, fold('folder-1', true, true)],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a redo of another action type', forward, inverse, unrelatedAction],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleFoldTrack.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('setTrackHeight (forbidForwardGuard: true, clamped, finite)', () => {
        const setHeight = (
            trackId: string,
            height: number,
            expectedHeight?: number
        ): Extract<AppAction, { type: 'setTrackHeight' }> => ({
            type: 'setTrackHeight',
            payload: expectedHeight === undefined ? { trackId, height } : { trackId, height, expectedHeight },
        });
        const forward = setHeight('t1', 140);
        const inverse = setHeight('t1', 80, 140);
        const redo = setHeight('t1', 140, 80);

        it('accepts the entry describe produces including clamped forward and saved out-of-range inverse heights', () => {
            expect(
                handleSetTrackHeight.validateSessionEntry?.(describeWithContext(handleSetTrackHeight, forward))
            ).toBe(true);

            const clampedForward = describeWithContext(handleSetTrackHeight, setHeight('t1', 999));
            expect(clampedForward.inverseAction).toEqual(setHeight('t1', 80, 300));
            expect(clampedForward.redoAction).toEqual(setHeight('t1', 300, 80));
            expect(handleSetTrackHeight.validateSessionEntry?.(clampedForward)).toBe(true);

            mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack({ id: 't1', height: 20 })] });
            const savedOutOfRange = describeWithContext(handleSetTrackHeight, setHeight('t1', 120));
            expect(savedOutOfRange.inverseAction).toEqual(setHeight('t1', 20, 120));
            expect(savedOutOfRange.redoAction).toEqual(setHeight('t1', 120, 30));
            expect(handleSetTrackHeight.validateSessionEntry?.(savedOutOfRange)).toBe(true);
        });

        it('accepts a null inverse without redo', () => {
            expect(handleSetTrackHeight.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a guarded forward', setHeight('t1', 140, 80), inverse, redo],
            [
                'a NaN forward height',
                setHeight('t1', Number.NaN),
                setHeight('t1', 80, Number.NaN),
                setHeight('t1', Number.NaN, 80),
            ],
            [
                'an Infinity forward height',
                setHeight('t1', Number.POSITIVE_INFINITY),
                setHeight('t1', 80, 300),
                setHeight('t1', 300, 80),
            ],
            [
                'a -Infinity forward height',
                setHeight('t1', Number.NEGATIVE_INFINITY),
                setHeight('t1', 80, 30),
                setHeight('t1', 30, 80),
            ],
            ['a NaN inverse height', forward, setHeight('t1', Number.NaN, 140), setHeight('t1', 140, Number.NaN)],
            [
                'an Infinity inverse height',
                forward,
                setHeight('t1', Number.POSITIVE_INFINITY, 140),
                setHeight('t1', 140, 300),
            ],
            [
                'an unclamped inverse expectedHeight',
                setHeight('t1', 999),
                setHeight('t1', 80, 999),
                setHeight('t1', 300, 80),
            ],
            ['an unclamped redo height', setHeight('t1', 999), setHeight('t1', 80, 300), setHeight('t1', 999, 80)],
            [
                'an unclamped redo expectedHeight',
                setHeight('t1', 120),
                setHeight('t1', 20, 120),
                setHeight('t1', 120, 20),
            ],
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, setHeight('t1', 80), redo],
            ['an unguarded redo', forward, inverse, setHeight('t1', 140)],
            ['a cross-track inverse', forward, setHeight('t2', 80, 140), redo],
            ['a cross-track redo', forward, inverse, setHeight('t2', 140, 80)],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleSetTrackHeight.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('setTrackColor (forbidForwardGuard: false)', () => {
        const setColor = (
            trackId: string,
            color: string,
            expectedColor?: string
        ): Extract<AppAction, { type: 'setTrackColor' }> => ({
            type: 'setTrackColor',
            payload: expectedColor === undefined ? { trackId, color } : { trackId, color, expectedColor },
        });
        const forward = setColor('t1', '#00ff00');
        const inverse = setColor('t1', '#111111', '#00ff00');
        const redo = setColor('t1', '#00ff00', '#111111');

        it('accepts unguarded and guarded forward entries produced by describe', () => {
            expect(handleSetTrackColor.validateSessionEntry?.(describeWithContext(handleSetTrackColor, forward))).toBe(
                true
            );
            expect(
                handleSetTrackColor.validateSessionEntry?.(
                    describeWithContext(handleSetTrackColor, setColor('t1', '#00ff00', '#111111'))
                )
            ).toBe(true);
            expect(handleSetTrackColor.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, setColor('t1', '#111111'), redo],
            ['an unguarded redo', forward, inverse, setColor('t1', '#00ff00')],
            ['a cross-track inverse', forward, setColor('t2', '#111111', '#00ff00'), redo],
            ['a cross-track redo', forward, inverse, setColor('t2', '#00ff00', '#111111')],
            ['an inverse expecting wrong color', forward, setColor('t1', '#111111', '#ff0000'), redo],
            ['a redo writing wrong color', forward, inverse, setColor('t1', '#ff0000', '#111111')],
            ['a redo expecting wrong color', forward, inverse, setColor('t1', '#00ff00', '#ff0000')],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleSetTrackColor.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('setTrackOutput (forbidForwardGuard: false)', () => {
        const setOutput = (
            trackId: string,
            outputId: string,
            expectedOutputId?: string
        ): Extract<AppAction, { type: 'setTrackOutput' }> => ({
            type: 'setTrackOutput',
            payload: expectedOutputId === undefined ? { trackId, outputId } : { trackId, outputId, expectedOutputId },
        });
        const forward = setOutput('t1', 'bus-1');
        const inverse = setOutput('t1', 'master', 'bus-1');
        const redo = setOutput('t1', 'bus-1', 'master');

        it('accepts unguarded and guarded forward entries produced by describe', () => {
            expect(
                handleSetTrackOutput.validateSessionEntry?.(describeWithContext(handleSetTrackOutput, forward))
            ).toBe(true);
            expect(
                handleSetTrackOutput.validateSessionEntry?.(
                    describeWithContext(handleSetTrackOutput, setOutput('t1', 'bus-1', 'master'))
                )
            ).toBe(true);
            expect(handleSetTrackOutput.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, setOutput('t1', 'master'), redo],
            ['an unguarded redo', forward, inverse, setOutput('t1', 'bus-1')],
            ['a cross-track inverse', forward, setOutput('t2', 'master', 'bus-1'), redo],
            ['a cross-track redo', forward, inverse, setOutput('t2', 'bus-1', 'master')],
            ['an inverse expecting wrong output', forward, setOutput('t1', 'master', 'bus-2'), redo],
            ['a redo writing wrong output', forward, inverse, setOutput('t1', 'bus-2', 'master')],
            ['a redo expecting wrong output', forward, inverse, setOutput('t1', 'bus-1', 'bus-2')],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleSetTrackOutput.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('setAutomationMode (forbidForwardGuard: false)', () => {
        const setMode = (
            trackId: string,
            mode: MockTrack['automationMode'],
            expectedMode?: MockTrack['automationMode']
        ): Extract<AppAction, { type: 'setAutomationMode' }> => ({
            type: 'setAutomationMode',
            payload: expectedMode === undefined ? { trackId, mode } : { trackId, mode, expectedMode },
        });
        const forward = setMode('t1', 'touch');
        const inverse = setMode('t1', 'read', 'touch');
        const redo = setMode('t1', 'touch', 'read');

        it('accepts unguarded and guarded forward entries produced by describe', () => {
            expect(
                handleSetAutomationMode.validateSessionEntry?.(describeWithContext(handleSetAutomationMode, forward))
            ).toBe(true);
            expect(
                handleSetAutomationMode.validateSessionEntry?.(
                    describeWithContext(handleSetAutomationMode, setMode('t1', 'touch', 'read'))
                )
            ).toBe(true);
            expect(handleSetAutomationMode.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, setMode('t1', 'read'), redo],
            ['an unguarded redo', forward, inverse, setMode('t1', 'touch')],
            ['a cross-track inverse', forward, setMode('t2', 'read', 'touch'), redo],
            ['a cross-track redo', forward, inverse, setMode('t2', 'touch', 'read')],
            ['an inverse expecting wrong mode', forward, setMode('t1', 'read', 'latch'), redo],
            ['a redo writing wrong mode', forward, inverse, setMode('t1', 'latch', 'read')],
            ['a redo expecting wrong mode', forward, inverse, setMode('t1', 'touch', 'latch')],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleSetAutomationMode.validateSessionEntry?.({
                    action,
                    inverseAction: badInverse,
                    redoAction: badRedo,
                })
            ).toBe(false);
        });
    });

    describe('renameTrack (forbidForwardGuard: false)', () => {
        const rename = (
            trackId: string,
            name: string,
            expectedName?: string
        ): Extract<AppAction, { type: 'renameTrack' }> => ({
            type: 'renameTrack',
            payload: expectedName === undefined ? { trackId, name } : { trackId, name, expectedName },
        });
        const forward = rename('t1', 'Vox');
        const inverse = rename('t1', 'Lead', 'Vox');
        const redo = rename('t1', 'Vox', 'Lead');

        it('accepts unguarded and guarded forward entries produced by describe', () => {
            expect(handleRenameTrack.validateSessionEntry?.(describeWithContext(handleRenameTrack, forward))).toBe(
                true
            );
            expect(
                handleRenameTrack.validateSessionEntry?.(
                    describeWithContext(handleRenameTrack, rename('t1', 'Vox', 'Lead'))
                )
            ).toBe(true);
            expect(handleRenameTrack.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, rename('t1', 'Lead'), redo],
            ['an unguarded redo', forward, inverse, rename('t1', 'Vox')],
            ['a cross-track inverse', forward, rename('t2', 'Lead', 'Vox'), redo],
            ['a cross-track redo', forward, inverse, rename('t2', 'Vox', 'Lead')],
            ['an inverse expecting wrong name', forward, rename('t1', 'Lead', 'Other'), redo],
            ['a redo writing wrong name', forward, inverse, rename('t1', 'Other', 'Lead')],
            ['a redo expecting wrong name', forward, inverse, rename('t1', 'Vox', 'Other')],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleRenameTrack.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('reorderTrack (forbidForwardGuard: false)', () => {
        const reorder = (
            trackId: string,
            newIndex: number,
            expectedIndex?: number
        ): Extract<AppAction, { type: 'reorderTrack' }> => ({
            type: 'reorderTrack',
            payload: expectedIndex === undefined ? { trackId, newIndex } : { trackId, newIndex, expectedIndex },
        });
        const forward = reorder('t1', 2);
        const inverse = reorder('t1', 0, 2);
        const redo = reorder('t1', 2, 0);

        it('accepts unguarded and guarded forward entries produced by describe', () => {
            expect(handleReorderTrack.validateSessionEntry?.(describeWithContext(handleReorderTrack, forward))).toBe(
                true
            );
            expect(
                handleReorderTrack.validateSessionEntry?.(describeWithContext(handleReorderTrack, reorder('t1', 2, 0)))
            ).toBe(true);
            expect(handleReorderTrack.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['an unguarded inverse', forward, reorder('t1', 0), redo],
            ['an unguarded redo', forward, inverse, reorder('t1', 2)],
            ['a cross-track inverse', forward, reorder('t2', 0, 2), redo],
            ['a cross-track redo', forward, inverse, reorder('t2', 2, 0)],
            ['an inverse expecting wrong index', forward, reorder('t1', 0, 1), redo],
            ['a redo writing wrong index', forward, inverse, reorder('t1', 1, 0)],
            ['a redo expecting wrong index', forward, inverse, reorder('t1', 2, 1)],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleReorderTrack.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });

    describe('muteTrack (forbidForwardGuard: false)', () => {
        const mute = (
            trackId: string,
            muted: boolean,
            expectedMuted: boolean
        ): Extract<AppAction, { type: 'muteTrack' }> => ({
            type: 'muteTrack',
            payload: { trackId, muted, expectedMuted },
        });
        const forward = mute('t1', true, false);
        const inverse = mute('t1', false, true);
        const redo = mute('t1', true, false);

        it('accepts the entry describe produces and a null inverse without redo', () => {
            expect(handleMuteTrack.validateSessionEntry?.(describeWithContext(handleMuteTrack, forward))).toBe(true);
            expect(handleMuteTrack.validateSessionEntry?.({ action: forward, inverseAction: null })).toBe(true);
        });

        it.each<[string, AppAction, AppAction | null, AppAction | undefined]>([
            ['a null inverse with a redo', forward, null, redo],
            ['a cross-track inverse', forward, mute('t2', false, true), redo],
            ['a cross-track redo', forward, inverse, mute('t2', true, false)],
            ['an inverse expecting wrong mute state', forward, mute('t1', false, false), redo],
            ['a redo writing wrong mute state', forward, inverse, mute('t1', false, false)],
            ['a redo expecting wrong mute state', forward, inverse, mute('t1', true, true)],
            ['an inverse of another action type', forward, unrelatedAction, redo],
            ['a missing redo', forward, inverse, undefined],
            ['a wrong forward action type', unrelatedAction, inverse, redo],
        ])('refuses %s', (_label, action, badInverse, badRedo) => {
            expect(
                handleMuteTrack.validateSessionEntry?.({ action, inverseAction: badInverse, redoAction: badRedo })
            ).toBe(false);
        });
    });
});

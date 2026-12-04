import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Clip, createTrack } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { admitsBatchClipEdit, type ClipEditAction } from '../admitsBatchClipEdit';
import { handleSplitClip } from '../handleSplitClip';

const rename = (clipId: string, name: string, expectedName?: string): ClipEditAction => ({
    type: 'renameClip',
    payload: { clipId, name, expectedName },
});
const nudge: ClipEditAction = { type: 'nudgeClip', payload: { clipId: 'c1', beats: 1 } };
const trimStart: ClipEditAction = { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 1 } };
/** A fresh split each time: a split is prepared once per action object. */
const split = (): AppAction => ({ type: 'splitClip', payload: { clipId: 'c1', beat: 4, rightClipId: 'c9' } });
const duplicate: AppAction = { type: 'duplicateClip', payload: { clipId: 'c1' } };

function seed(clip: Partial<Clip>): void {
    const track = createTrack({ id: 'track-1', name: 'T', kind: 'midi', withoutDefaultDevice: true });
    trackStore.set({
        ...defaultTrackState,
        tracks: [{ ...track, clips: [ClipDummy.create({ id: 'c1', trackId: 'track-1', endBeat: 8, ...clip })] }],
    });
}

function seedClipLane(): void {
    automationStore.set({
        lanes: [
            {
                id: 'clip-lane',
                trackId: 'track-1',
                clipId: 'c1',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [{ id: 'point', beat: 2, value: 0.5, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    });
}

/**
 * How the batch reaches validation: fresh, or replayed from recorded history by grouped undo or redo, with the edit
 * carrying its guard or not.
 */
type Step = { guarded: boolean; replay: boolean };

const FRESH: Step = { guarded: false, replay: false };
const GUARDED_FRESH: Step = { guarded: true, replay: false };
const GUARDED_REPLAY: Step = { guarded: true, replay: true };
const UNGUARDED_REPLAY: Step = { guarded: false, replay: true };

/**
 * Whether the edit at `actionIndex` of `actions` is admitted as `step` reaches it. Each split is first prepared as
 * batch admission prepares it, which is what lets the plan project it.
 */
function admits(actions: AppAction[], actionIndex: number, step: Step = FRESH): boolean {
    for (const [index, prior] of actions.entries()) {
        if (prior.type === 'splitClip') {
            handleSplitClip.materializeCommandArguments?.(prior, { actions, actionIndex: index });
        }
    }
    const action = actions[actionIndex];
    if (action === undefined || !isClipEdit(action)) {
        throw new Error('Expected a clip edit at the index');
    }
    return admitsBatchClipEdit(action, step.guarded, { actions, actionIndex, replaysRecordedHistory: step.replay });
}

function isClipEdit(action: AppAction): action is ClipEditAction {
    return action.type === 'renameClip' || action.type === 'nudgeClip' || action.type === 'trimClipStart';
}

describe('admitsBatchClipEdit', () => {
    beforeEach(() => {
        automationStore.set({ lanes: [] });
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
    });

    it('admits a single action as it always was, even one whose clip is absent', () => {
        seed({ type: 'midi' });

        expect(admits([rename('missing', 'x')], 0)).toBe(true);
        expect(admitsBatchClipEdit(rename('missing', 'x'), false)).toBe(true);
    });

    describe('(a) the plan knows the clip as the earlier actions leave it', () => {
        it('admits an edit after a projected edit of the clip', () => {
            seed({ type: 'midi' });

            expect(admits([rename('c1', 'a'), rename('c1', 'b')], 1)).toBe(true);
        });

        it('refuses an edit after an action the plan does not project, a recorded leg included', () => {
            seed({ type: 'midi' });

            expect(admits([duplicate, rename('c1', 'b')], 1)).toBe(false);
            expect(admits([duplicate, rename('c1', 'b', 'Test Clip')], 1, GUARDED_REPLAY)).toBe(false);
        });
    });

    describe('(b) the plan projects the edit itself', () => {
        it('admits a MIDI start trim beside another edit', () => {
            seed({ type: 'midi' });

            expect(admits([rename('c1', 'a'), trimStart], 1)).toBe(true);
        });

        it('refuses an audio start trim beside any other action, and admits it alone', () => {
            seed({ type: 'audio' });

            expect(admits([rename('c1', 'a'), trimStart], 1)).toBe(false);
            expect(admits([rename('other', 'a'), trimStart], 1)).toBe(false);
            expect(admits([trimStart], 0)).toBe(true);
        });
    });

    describe('(c) the edit does not target a clip minted earlier in the batch', () => {
        it('refuses an edit of the right fragment a split in the batch mints', () => {
            seed({ type: 'midi' });

            expect(admits([split(), rename('c9', 'b')], 1)).toBe(false);
        });

        it('admits an edit of the fragment that keeps the clip id', () => {
            seed({ type: 'midi' });

            expect(admits([split(), rename('c1', 'b')], 1)).toBe(true);
        });
    });

    describe('every other action touching the clip is a split or an edit the plan projects', () => {
        it('admits a fresh edit before a split or a projected edit of the clip', () => {
            seed({ type: 'midi' });

            expect(admits([rename('c1', 'a'), split()], 0)).toBe(true);
            expect(admits([rename('c1', 'a'), nudge], 0)).toBe(true);
        });

        it('refuses a fresh edit before an action the plan does not project, and admits a replayed guarded leg there', () => {
            seed({ type: 'midi' });

            expect(admits([rename('c1', 'a'), duplicate], 0)).toBe(false);
            expect(admits([rename('c1', 'a', 'Test Clip'), duplicate], 0, GUARDED_REPLAY)).toBe(true);
        });

        it('refuses a fresh edit carrying the guard a recorded leg carries, and a replayed leg without one', () => {
            seed({ type: 'midi' });

            expect(admits([rename('c1', 'a', 'Test Clip'), duplicate], 0, GUARDED_FRESH)).toBe(false);
            expect(admits([rename('c1', 'a'), duplicate], 0, UNGUARDED_REPLAY)).toBe(false);
        });

        it('refuses a fresh edit before an audio start trim of the clip', () => {
            seed({ type: 'audio' });

            expect(admits([rename('c1', 'a'), trimStart], 0)).toBe(false);
        });
    });

    describe('(d) the edit does not move the rows or clip-scoped lanes of a clip split earlier in the batch', () => {
        it('refuses a nudge of a split clip that owns a clip-scoped lane', () => {
            seed({ type: 'midi' });
            seedClipLane();

            expect(admits([split(), nudge], 1)).toBe(false);
            expect(admits([split(), nudge], 1, GUARDED_FRESH)).toBe(false);
        });

        it('admits a nudge of a split clip that owns no clip-scoped lane', () => {
            seed({ type: 'midi' });

            expect(admits([split(), nudge], 1)).toBe(true);
        });
    });
});

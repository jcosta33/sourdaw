import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultTimelineEditingState,
    defaultTrackState,
    timelineEditingStore,
    trackStore,
    type TimelineEditingState,
} from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { getCommandContext } from '../../getCommandContext';
import { getCommandInapplicabilityReason } from '../../getCommandInapplicabilityReason';
import { automationCommands } from '../AutomationCommands';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
}));

function lane(id: string, trackId: string, overrides: Partial<AutomationLane> = {}): AutomationLane {
    return {
        id,
        trackId,
        parameterId: id,
        parameterName: id,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
        ...overrides,
    };
}

/** Holds the project's first lane, expanded, on a track that is not selected. */
const otherTrackLane = lane('lane-a', 'track-a');

function selectTrack(selectedTrackId: string | null): void {
    const tracks = ['track-a', 'track-b'].map((id) =>
        createTrack({ id, name: id, kind: 'midi', withoutDefaultDevice: true })
    );
    trackStore.set({ ...defaultTrackState, tracks, selectedTrackId });
}

const inlineAutomation: TimelineEditingState = { ...defaultTimelineEditingState, automationVisibility: 'overlay' };

/** Lane B1 is collapsed in the panel and lane B2 expanded; inline automation can draw both. */
const onePanelExpandedLane = [lane('lane-b1', 'track-b', { collapsed: true }), lane('lane-b2', 'track-b')];

function foldSelectedTrackAway(): void {
    const folder = createTrack({ id: 'folder', name: 'Folder', kind: 'folder', withoutDefaultDevice: true });
    const child = createTrack({ id: 'track-b', name: 'track-b', kind: 'midi', withoutDefaultDevice: true });
    trackStore.set({
        ...defaultTrackState,
        tracks: [
            { ...folder, collapsed: true },
            { ...child, parentId: folder.id },
        ],
        selectedTrackId: child.id,
    });
}

function hideSelectedTrack(): void {
    const track = createTrack({ id: 'track-b', name: 'track-b', kind: 'midi', withoutDefaultDevice: true });
    trackStore.set({ ...defaultTrackState, tracks: [{ ...track, hidden: true }], selectedTrackId: track.id });
}

function findCommand(id: string): (typeof automationCommands)[number] {
    const command = automationCommands.find((entry) => entry.id === id);
    if (!command) {
        throw new Error(`Expected the ${id} command`);
    }
    return command;
}

function runAction(id: string): void {
    const { action } = findCommand(id);
    if (typeof action !== 'function') {
        throw new TypeError(`Expected a callable action for ${id}`);
    }
    action();
}

const transforms = [
    { id: 'scale-automation', type: 'scaleAutomation', extraPayload: { factor: 1.2 } },
    { id: 'invert-automation', type: 'invertAutomation', extraPayload: {} },
    { id: 'thin-automation', type: 'thinAutomation', extraPayload: {} },
];

const targetCases = [
    {
        name: 'the selected track has one lane',
        lanes: [lane('lane-b', 'track-b')],
        target: 'lane-b',
    },
    {
        name: 'the selected track has one collapsed lane',
        lanes: [lane('lane-b', 'track-b', { collapsed: true })],
        target: 'lane-b',
    },
    {
        name: 'one of several lanes on the selected track is expanded',
        lanes: [
            lane('lane-b1', 'track-b', { collapsed: true }),
            lane('lane-b2', 'track-b'),
            lane('lane-b3', 'track-b', { collapsed: true }),
        ],
        target: 'lane-b2',
    },
    {
        name: 'the selected track also has an expanded clip lane',
        lanes: [lane('lane-clip', 'track-b', { clipId: 'clip-b' }), lane('lane-b', 'track-b', { collapsed: true })],
        target: 'lane-b',
    },
    {
        name: 'inline automation is off and one lane is expanded in the panel',
        lanes: onePanelExpandedLane,
        target: 'lane-b2',
    },
    {
        name: 'inline automation draws only one of the collapsed lanes',
        lanes: [lane('lane-b1', 'track-b', { collapsed: true }), lane('lane-b2', 'track-b', { collapsed: true })],
        editing: { ...inlineAutomation, automationSubLanes: { 'track-b': ['lane-b2'] } },
        target: 'lane-b2',
    },
    {
        name: 'the only lane on the track is hidden and disabled',
        lanes: [lane('lane-b', 'track-b', { visible: false, enabled: false })],
        target: 'lane-b',
    },
];

const refusalCases = [
    {
        name: 'no track is selected',
        selectedTrackId: null,
        lanes: [lane('lane-b', 'track-b')],
        reason: 'Select a track first.',
    },
    {
        name: 'the selected track does not exist',
        selectedTrackId: 'track-gone',
        lanes: [lane('lane-gone', 'track-gone')],
        reason: 'Select a track first.',
    },
    {
        name: 'only another track has a lane',
        selectedTrackId: 'track-b',
        lanes: [],
        reason: 'Create an automation lane on the selected track first.',
    },
    {
        name: 'the selected track has only a clip lane',
        selectedTrackId: 'track-b',
        lanes: [lane('lane-clip', 'track-b', { clipId: 'clip-b' })],
        reason: 'Create an automation lane on the selected track first.',
    },
    {
        name: 'several lanes on the selected track are all collapsed',
        selectedTrackId: 'track-b',
        lanes: [lane('lane-b1', 'track-b', { collapsed: true }), lane('lane-b2', 'track-b', { collapsed: true })],
        reason: 'Expand only the automation lane you want to change.',
    },
    {
        name: 'two lanes on the selected track are expanded',
        selectedTrackId: 'track-b',
        lanes: [lane('lane-b1', 'track-b'), lane('lane-b2', 'track-b')],
        reason: 'Expand only the automation lane you want to change.',
    },
    {
        name: 'one lane is expanded in the panel and inline automation also draws a collapsed one',
        selectedTrackId: 'track-b',
        lanes: onePanelExpandedLane,
        editing: inlineAutomation,
        reason: 'Turn off Inline automation and expand only the lane you want to change.',
    },
];

describe('automationCommands', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        timelineEditingStore.set(defaultTimelineEditingState);
        selectTrack('track-b');
        automationStore.set({ lanes: [otherTrackLane] });
    });

    it('exposes scale, invert, and thin automation commands under the Automation category', () => {
        expect(
            automationCommands.map((entry) => ({ id: entry.id, label: entry.label, category: entry.category }))
        ).toEqual([
            { id: 'scale-automation', label: 'Scale Automation', category: 'Automation' },
            { id: 'invert-automation', label: 'Invert Automation', category: 'Automation' },
            { id: 'thin-automation', label: 'Thin Automation Points', category: 'Automation' },
        ]);
    });

    describe.each(transforms)('$id', ({ id, type, extraPayload }) => {
        it.each(targetCases)('changes the lane $target when $name', ({ lanes, target, editing }) => {
            timelineEditingStore.set(editing ?? defaultTimelineEditingState);
            automationStore.set({ lanes: [otherTrackLane, ...lanes] });

            expect(getCommandInapplicabilityReason(findCommand(id))).toBeNull();
            runAction(id);

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type,
                payload: { laneId: target, ...extraPayload },
            });
        });

        it.each(refusalCases)('is unavailable and dispatches nothing when $name', (refusal) => {
            timelineEditingStore.set(refusal.editing ?? defaultTimelineEditingState);
            selectTrack(refusal.selectedTrackId);
            automationStore.set({ lanes: [otherTrackLane, ...refusal.lanes] });

            expect(getCommandInapplicabilityReason(findCommand(id))).toBe(refusal.reason);
            runAction(id);

            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('counts no inline lane for a track folded out of the timeline', () => {
            timelineEditingStore.set(inlineAutomation);
            foldSelectedTrackAway();
            automationStore.set({ lanes: [otherTrackLane, ...onePanelExpandedLane] });

            runAction(id);

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type,
                payload: { laneId: 'lane-b2', ...extraPayload },
            });
        });

        it('counts the inline lanes of a hidden track while hidden tracks are shown', () => {
            timelineEditingStore.set({ ...inlineAutomation, showHiddenTracks: true });
            hideSelectedTrack();
            automationStore.set({ lanes: [otherTrackLane, ...onePanelExpandedLane] });

            expect(getCommandInapplicabilityReason(findCommand(id))).toBe(
                'Turn off Inline automation and expand only the lane you want to change.'
            );
            runAction(id);

            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('resolves the lane again at execution, after the displayed context was built', () => {
            automationStore.set({ lanes: [otherTrackLane, lane('lane-b', 'track-b')] });
            selectTrack('track-a');
            const displayed = getCommandContext();
            selectTrack('track-b');

            expect(getCommandInapplicabilityReason(findCommand(id), displayed)).toBeNull();
            runAction(id);

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type,
                payload: { laneId: 'lane-b', ...extraPayload },
            });
        });
    });
});

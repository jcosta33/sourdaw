import { beforeEach, describe, expect, it } from 'vitest';

import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTimelineEditingState,
    defaultTrackState,
    trackStore,
} from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';

import { aiCommands } from '../commands/AiCommands';
import { automationCommands } from '../commands/AutomationCommands';
import { clipCommands } from '../commands/ClipCommands';
import { elasticCommands } from '../commands/ElasticCommands';
import { midiCommands } from '../commands/MidiCommands';
import { getCommandContext } from '../getCommandContext';
import { getCommandInapplicabilityReason } from '../getCommandInapplicabilityReason';

const midiContext = {
    selectedClipId: 'midi',
    selectedClipIds: ['midi', 'other'],
    selectedClipType: 'midi' as const,
    automationTarget: { status: 'available' as const, laneId: 'lane' },
};
const audioContext = { ...midiContext, selectedClipType: 'audio' as const };

describe('palette context snapshots', () => {
    beforeEach(() => {
        trackStore.set(defaultTrackState);
        clipSelectionStore.set(defaultClipSelectionState);
        automationStore.set({ lanes: [] });
    });

    it('uses explicit snapshots rather than the current stores and preserves primary selection precedence', () => {
        const context = getCommandContext({
            tracks: defaultTrackState,
            selection: {
                ...defaultClipSelectionState,
                selectedClipId: 'fallback',
                selectedClipIds: ['first', 'second'],
            },
            automation: { lanes: [] },
            timelineEditing: defaultTimelineEditingState,
        });
        expect(context).toEqual({
            selectedClipId: 'first',
            selectedClipIds: ['first', 'second'],
            selectedClipType: null,
            automationTarget: { status: 'unavailable', reason: 'Select a track first.' },
        });
        expect(getCommandContext()).toEqual({
            selectedClipId: null,
            selectedClipIds: [],
            selectedClipType: null,
            automationTarget: { status: 'unavailable', reason: 'Select a track first.' },
        });
    });

    it('resolves the automation target from the supplied track and lane snapshots', () => {
        const track = createTrack({ id: 'track', name: 'Track', kind: 'midi', withoutDefaultDevice: true });
        const lane = {
            id: 'lane',
            trackId: 'track',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };

        const context = getCommandContext({
            tracks: { ...defaultTrackState, tracks: [track], selectedTrackId: 'track' },
            selection: defaultClipSelectionState,
            automation: { lanes: [lane] },
            timelineEditing: defaultTimelineEditingState,
        });

        expect(context.automationTarget).toEqual({ status: 'available', laneId: 'lane' });

        const inline = getCommandContext({
            tracks: { ...defaultTrackState, tracks: [track], selectedTrackId: 'track' },
            selection: defaultClipSelectionState,
            automation: { lanes: [lane, { ...lane, id: 'collapsed', parameterId: 'pan', collapsed: true }] },
            timelineEditing: { ...defaultTimelineEditingState, automationVisibility: 'overlay' },
        });

        expect(inline.automationTarget).toEqual({
            status: 'unavailable',
            reason: 'Turn off Inline automation and expand only the lane you want to change.',
        });
    });

    it.each([...midiCommands, ...aiCommands].filter((command) => command.getInapplicabilityReason))(
        '$label uses the supplied MIDI context and rereads live context for execution',
        (command) => {
            expect(getCommandInapplicabilityReason(command, midiContext)).toBeNull();
            expect(getCommandInapplicabilityReason(command, audioContext)).toBe('Select a MIDI clip first.');
            expect(getCommandInapplicabilityReason(command)).toBe('Select a MIDI clip first.');
        }
    );

    it.each([...clipCommands, ...elasticCommands].filter((command) => command.getInapplicabilityReason))(
        '$label uses the supplied clip context without authorizing live execution',
        (command) => {
            expect(getCommandInapplicabilityReason(command, audioContext)).toBeNull();
            expect(getCommandInapplicabilityReason(command)).not.toBeNull();
        }
    );

    it.each(automationCommands)(
        '$label uses the supplied automation context and rereads live lanes for execution',
        (command) => {
            expect(getCommandInapplicabilityReason(command, midiContext)).toBeNull();
            expect(getCommandInapplicabilityReason(command)).toBe('Select a track first.');
        }
    );
});

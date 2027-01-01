import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { type MacroReplayIdMappings } from '../MacroReplayIdMappings';
import { macroReplayRemapByActionType } from '../MacroReplayRemap';

function createMappings(trackAlternativeIds: ReadonlyArray<readonly [string, string]>): MacroReplayIdMappings {
    return {
        tempoRowIds: new Map(),
        tempoAdds: new Map(),
        automationLaneIds: new Map(),
        automationPointIds: new Map(),
        sidechainRouteIds: new Map(),
        chordEventIds: new Map(),
        layerIds: new Map(),
        regionIds: new Map(),
        vcaGroupIds: new Map(),
        markerIds: new Map(),
        sectionIds: new Map(),
        trackAlternativeIds: new Map(trackAlternativeIds),
        scratchPadSectionIds: new Map(),
        clipIds: new Map(),
    };
}

describe('macroReplayRemapByActionType for track alternatives', () => {
    it('remaps expectedActiveAlternativeId on switchTrackAlternative when present', () => {
        const action: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
                expectedActiveAlternativeId: 'recorded-alt-1',
            },
        };
        const mappings = createMappings([
            ['recorded-alt-1', 'replayed-alt-1'],
            ['recorded-alt-2', 'replayed-alt-2'],
        ]);

        macroReplayRemapByActionType.switchTrackAlternative(action, mappings);

        expect(action.payload).toEqual({
            trackId: 'track-1',
            alternativeId: 'replayed-alt-2',
            expectedActiveAlternativeId: 'replayed-alt-1',
        });
    });

    it('leaves unmapped or omitted expectedActiveAlternativeId untouched on switchTrackAlternative', () => {
        const unmapped: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
                expectedActiveAlternativeId: 'existing-alt',
            },
        };
        const omitted: Extract<AppAction, { type: 'switchTrackAlternative' }> = {
            type: 'switchTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
            },
        };
        const mappings = createMappings([['recorded-alt-2', 'replayed-alt-2']]);

        macroReplayRemapByActionType.switchTrackAlternative(unmapped, mappings);
        macroReplayRemapByActionType.switchTrackAlternative(omitted, mappings);

        expect(unmapped.payload.expectedActiveAlternativeId).toBe('existing-alt');
        expect('expectedActiveAlternativeId' in omitted.payload).toBe(false);
    });

    it('remaps alternativeId, fallbackAlternativeId, and expectedActiveAlternativeId on deleteTrackAlternative', () => {
        const action: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
                fallbackAlternativeId: 'recorded-alt-1',
                expectedActiveAlternativeId: 'recorded-alt-2',
            },
        };
        const mappings = createMappings([
            ['recorded-alt-1', 'replayed-alt-1'],
            ['recorded-alt-2', 'replayed-alt-2'],
        ]);

        macroReplayRemapByActionType.deleteTrackAlternative(action, mappings);

        expect(action.payload).toEqual({
            trackId: 'track-1',
            alternativeId: 'replayed-alt-2',
            fallbackAlternativeId: 'replayed-alt-1',
            expectedActiveAlternativeId: 'replayed-alt-2',
        });
    });

    it('leaves unmapped or omitted expectedActiveAlternativeId untouched on deleteTrackAlternative', () => {
        const unmapped: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
                fallbackAlternativeId: 'main-alt',
                expectedActiveAlternativeId: 'main-alt',
            },
        };
        const omitted: Extract<AppAction, { type: 'deleteTrackAlternative' }> = {
            type: 'deleteTrackAlternative',
            payload: {
                trackId: 'track-1',
                alternativeId: 'recorded-alt-2',
            },
        };
        const mappings = createMappings([['recorded-alt-2', 'replayed-alt-2']]);

        macroReplayRemapByActionType.deleteTrackAlternative(unmapped, mappings);
        macroReplayRemapByActionType.deleteTrackAlternative(omitted, mappings);

        expect(unmapped.payload).toEqual({
            trackId: 'track-1',
            alternativeId: 'replayed-alt-2',
            fallbackAlternativeId: 'main-alt',
            expectedActiveAlternativeId: 'main-alt',
        });
        expect('expectedActiveAlternativeId' in omitted.payload).toBe(false);
    });
});

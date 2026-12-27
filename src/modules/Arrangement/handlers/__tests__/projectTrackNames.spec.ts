import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { createTrack } from '../../models/Track';
import { projectTrackNames, trackNameProjectionByActionType } from '../projectTrackNames';

const rows = [
    { id: 'a', kind: 'audio', name: 'Audio 1' },
    { id: 'm', kind: 'master', name: 'Master' },
];

describe('projectTrackNames', () => {
    it('changes the planned names for exactly these actions', () => {
        const keep = trackNameProjectionByActionType.selectTrack;
        const changingEntries = Object.entries(trackNameProjectionByActionType).filter(([, entry]) => entry !== keep);
        const changing = changingEntries.map(([type]) => type).sort();
        expect(changing).toEqual(
            ['addTrack', 'createBus', 'renameTrack', 'removeTrack', 'discardCreatedTrack', 'restoreTrack'].sort()
        );
    });

    it('appends an added track under its explicit or next default name', () => {
        expect(
            projectTrackNames(rows, { type: 'addTrack', payload: { id: 'b', kind: 'audio', name: 'Drums' } })
        ).toEqual([...rows, { id: 'b', kind: 'audio', name: 'Drums' }]);
        expect(projectTrackNames(rows, { type: 'addTrack', payload: { id: 'b', kind: 'audio' } }).at(-1)?.name).toBe(
            'Audio 2'
        );
    });

    it('appends a created bus', () => {
        expect(projectTrackNames(rows, { type: 'createBus', payload: { busId: 'bus', name: 'Verb' } }).at(-1)).toEqual({
            id: 'bus',
            kind: 'bus',
            name: 'Verb',
        });
    });

    it('renames only the named track', () => {
        expect(
            projectTrackNames(rows, { type: 'renameTrack', payload: { trackId: 'a', name: 'Lead' } }).map(
                (row) => row.name
            )
        ).toEqual(['Lead', 'Master']);
    });

    it('drops a removed or discarded track but never the master', () => {
        const removals = (trackId: string): AppAction[] => [
            { type: 'removeTrack', payload: { trackId } },
            { type: 'discardCreatedTrack', payload: { trackId } },
        ];
        for (const action of removals('a')) {
            expect(projectTrackNames(rows, action).map((row) => row.id)).toEqual(['m']);
        }
        for (const action of removals('m')) {
            expect(projectTrackNames(rows, action).map((row) => row.id)).toEqual(['a', 'm']);
        }
    });

    it('leaves the names of an unrelated action alone', () => {
        expect(projectTrackNames(rows, { type: 'selectTrack', payload: { trackId: 'a' } })).toBe(rows);
    });

    it('projects a restored vca track followed by a default-named addTrack without throwing', () => {
        const restoreVca: AppAction = {
            type: 'restoreTrack',
            payload: {
                trackId: 'vca-1',
                trackSnapshot: createTrack({ id: 'vca-1', name: 'VCA 1', kind: 'vca' }),
                trackName: 'VCA 1',
                trackKind: 'vca',
                trackGain: 1,
                trackParentId: null,
                trackIndex: 2,
                wasSelected: false,
                routingPatches: [],
                automationLaneSnapshots: [],
                clipSatellites: [],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                takeLaneSnapshots: [],
                sidechainRouteSnapshots: [],
                ownedModulatorSnapshots: [],
                incomingModulationMappingSnapshots: [],
            },
        };
        const afterRestore = projectTrackNames(rows, restoreVca);
        expect(afterRestore.at(-1)).toEqual({ id: 'vca-1', kind: 'vca', name: 'VCA 1' });

        const afterAdd = projectTrackNames(afterRestore, { type: 'addTrack', payload: { id: 'vca-2', kind: 'vca' } });
        expect(afterAdd.at(-1)).toEqual({ id: 'vca-2', kind: 'vca', name: 'VCA 2' });
    });
});

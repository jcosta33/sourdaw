import { afterEach, describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';

import { serializeAudioGraphCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { panLawState } from '../../engineAccess/panLawState';
import { buildNativeOfflineGraphCommands } from '../buildNativeOfflineGraphCommands';
import { buildNativeSubgraphGraphCommands } from '../buildNativeSubgraphGraphCommands';

function makeTrack(overrides?: Partial<Track>): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

describe('buildNativeSubgraphGraphCommands pan law & freeze bypass', () => {
    const originalPanLaw = panLawState.panLawDb;

    afterEach(() => {
        panLawState.panLawDb = originalPanLaw;
    });

    it('sets bypassPanLaw on the target strip for keepLive freeze prints and emits immediate set-pan-law', () => {
        panLawState.panLawDb = -6;
        const target = makeTrack({ id: 'target' });
        const feeder = makeTrack({ id: 'feeder', outputId: 'target' });

        const { stripCommands } = buildNativeSubgraphGraphCommands({
            renderableTracks: [feeder, target],
            projectTracks: [feeder, target],
            targetTrackId: 'target',
            printTrackIds: [],
            includeAutomation: true,
            targetMixer: 'keepLive',
            includeTargetVca: false,
            contributingTrackIds: new Set(['feeder', 'target']),
            honorMutedTrackIds: new Set(),
            projectDevice: () => ({ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }),
        });

        const targetCreate = stripCommands.find((cmd) => cmd.kind === 'create-track-strip' && cmd.trackId === 'target');
        const feederCreate = stripCommands.find((cmd) => cmd.kind === 'create-track-strip' && cmd.trackId === 'feeder');
        const panLawCommand = stripCommands.find((cmd) => cmd.kind === 'set-pan-law');

        expect(targetCreate).toMatchObject({ kind: 'create-track-strip', trackId: 'target', bypassPanLaw: true });
        expect(feederCreate).not.toHaveProperty('bypassPanLaw');
        expect(panLawCommand).toEqual({ kind: 'set-pan-law', panLawDb: -6, smoothed: false });

        expect(serializeAudioGraphCommand(panLawCommand!)).toEqual({
            kind: 'set-pan-law',
            panLawDb: -6,
            smoothed: false,
        });
        expect(serializeAudioGraphCommand(targetCreate!)).toMatchObject({
            kind: 'create-track-strip',
            trackId: 'target',
            bypassPanLaw: true,
        });
    });

    it('omits bypassPanLaw when baking target mixer with automation', () => {
        panLawState.panLawDb = 0;
        const target = makeTrack({ id: 'target' });

        const { stripCommands } = buildNativeSubgraphGraphCommands({
            renderableTracks: [target],
            projectTracks: [target],
            targetTrackId: 'target',
            printTrackIds: [],
            includeAutomation: true,
            targetMixer: 'bake',
            includeTargetVca: true,
            contributingTrackIds: new Set(['target']),
            honorMutedTrackIds: new Set(),
            projectDevice: () => ({ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }),
        });

        const targetCreate = stripCommands.find((cmd) => cmd.kind === 'create-track-strip' && cmd.trackId === 'target');
        expect(targetCreate).not.toHaveProperty('bypassPanLaw');
        expect(stripCommands.find((cmd) => cmd.kind === 'set-pan-law')).toEqual({
            kind: 'set-pan-law',
            panLawDb: 0,
            smoothed: false,
        });
    });

    it('bypasses pan law on the master strip in buildNativeOfflineGraphCommands', () => {
        panLawState.panLawDb = -6;
        const master = makeTrack({ id: 'master', kind: 'master' });
        const audio = makeTrack({ id: 'audio-1', kind: 'audio' });

        const { stripCommands } = buildNativeOfflineGraphCommands({
            renderableTracks: [master, audio],
            projectTracks: [master, audio],
            contributingTrackIds: new Set(['master', 'audio-1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        const masterCreate = stripCommands.find((cmd) => cmd.kind === 'create-track-strip' && cmd.trackId === 'master');
        const audioCreate = stripCommands.find((cmd) => cmd.kind === 'create-track-strip' && cmd.trackId === 'audio-1');

        expect(masterCreate).toMatchObject({ kind: 'create-track-strip', trackId: 'master', bypassPanLaw: true });
        expect(audioCreate).not.toHaveProperty('bypassPanLaw');
        expect(stripCommands.find((cmd) => cmd.kind === 'set-pan-law')).toEqual({
            kind: 'set-pan-law',
            panLawDb: -6,
            smoothed: false,
        });
    });
});

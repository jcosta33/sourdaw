import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';

import { type ProjectContext } from '../models/ProjectContext';
import { bridgeDeviceToolCall } from '../transformers/llmActionStrategies/deviceStrategy';
import { bridgeRoutingToolCall } from '../transformers/llmActionStrategies/routingStrategy';
import { bridgeTrackToolCall } from '../transformers/llmActionStrategies/trackStrategy';

export const projectContext: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 0,
    metronomeEnabled: false,
    metronomeVolume: 0,
    masterGain: 1,
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
    tracks: [
        {
            id: 'track-vox',
            name: 'Vox',
            kind: 'audio',
            muted: false,
            soloed: false,
            soloSafe: false,
            armed: false,
            gain: 1,
            pan: 0,
            automationMode: 'read',
            clipCount: 0,
            deviceCount: 0,
            clips: [],
            devices: [],
        },
    ],
};

export const folderContext: ProjectContext = {
    ...projectContext,
    tracks: [...projectContext.tracks, { ...projectContext.tracks[0]!, id: 'track-drums-folder', kind: 'folder' }],
};

export const foreignCall = { name: 'addMarker', arguments: { beat: 0, name: 'Intro' } };

// ── Untested-guard pins (issue #4110) ───────────────────────────────────
//
// Each case crosses exactly one guard: the rejected input differs from an
// accepted twin only in the guarded property, and the exact rejection text the
// branch emits is asserted. Weakening or removing any guard turns its twin
// green and leaves the rejecting case red.

export const guardContext: ProjectContext = {
    ...projectContext,
    availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
    tracks: [
        {
            ...projectContext.tracks[0]!,
            id: 'track-vox',
            name: 'Vox',
            sends: [{ busId: 'bus-drums', level: 0.5, preFader: false }],
            devices: [
                {
                    id: 'device-vox-eq',
                    name: 'Vox EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Mix', type: 'float', value: 0.5, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        },
        { ...projectContext.tracks[0]!, id: 'bus-drums', name: 'Drum Bus', kind: 'bus' },
        { ...projectContext.tracks[0]!, id: 'bus-empty', name: 'Empty Bus', kind: 'bus' },
        { ...projectContext.tracks[0]!, id: 'master', name: 'Master', kind: 'master' },
        {
            ...projectContext.tracks[0]!,
            id: 'track-gtr',
            name: 'Guitar',
            devices: [
                { id: 'device-gtr-comp', name: 'Compressor', type: 'builtin-sidechain-compressor', bypassed: false },
            ],
        },
        {
            ...projectContext.tracks[0]!,
            id: 'track-frozen',
            name: 'Frozen Print',
            frozen: true,
            devices: [
                {
                    id: 'device-frozen-eq',
                    name: 'Frozen EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Mix', type: 'float', value: 0.5, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        },
    ],
};

export const bridgeCall = (name: string, args: Record<string, unknown>, index = 0): unknown => {
    const track = bridgeTrackToolCall({ call: { name, arguments: args }, context: guardContext, index });
    if (track !== null) {
        return track;
    }
    const routing = bridgeRoutingToolCall({
        acceptsSidechainInput,
        call: { name, arguments: args },
        context: guardContext,
        index,
        sidechainRouteDeviceAdmissions: [],
    });
    if (routing !== null) {
        return routing;
    }
    return bridgeDeviceToolCall({
        call: { name, arguments: args },
        context: guardContext,
        index,
        sectionSignatures: [],
    });
};

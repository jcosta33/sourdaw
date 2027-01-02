/**
 * The wire mirror, pinned as literals.
 *
 * `graph.rs` deserializes with `#[serde(tag = "kind", rename_all =
 * "kebab-case")]` and camelCase fields, and this file states the resulting
 * spellings as expected objects rather than deriving them — a derivation
 * compared against itself asserts nothing, which is the same reason
 * `commands.spec.ts` writes its argument table out by hand.
 */
import { describe, expect, it } from 'vitest';

import { type AudioGraphCommandBatch } from '../../../models/AudioGraphBackend';
import { serializeAudioGraphCommandBatch } from '../serializeAudioGraphCommandBatch';

/** The smallest thing that reads as decoded material for this seam. */
function fakeAudioBuffer(frames: number): AudioBuffer {
    const stub = {
        numberOfChannels: 2,
        length: frames,
        sampleRate: 48_000,
        getChannelData: () => new Float32Array(frames),
    };
    // The serializer never dereferences the buffer — stripping it is the law
    // under test — so a structural stub carries the identity well enough.
    return stub as unknown as AudioBuffer;
}

describe('serializeAudioGraphCommandBatch', () => {
    it('carries no-value device Hold and the tagged VCA update before raw replay', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-device-parameter',
                    target: { kind: 'device-parameter', trackId: 't', deviceId: 'd', parameterId: '7' },
                    write: { shape: 'hold', time: 2 },
                },
                { kind: 'set-strip-vca-multiplier', trackId: 't', multiplier: 0.5 },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 't' },
                    write: { shape: 'hold', time: 2 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 't' },
                    write: { shape: 'step', value: 1.5, time: 2 },
                },
            ],
        });
        expect(wire).toEqual({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-device-parameter',
                    target: { kind: 'device-parameter', trackId: 't', deviceId: 'd', parameterId: '7' },
                    write: { shape: 'hold', time: 2 },
                },
                { kind: 'set-strip-vca-multiplier', trackId: 't', multiplier: 0.5 },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 't' },
                    write: { shape: 'hold', time: 2 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 't' },
                    write: { shape: 'step', value: 1.5, time: 2 },
                },
            ],
        });
        expect(wire.commands[0]).not.toHaveProperty('write.value');
    });

    it('keeps the hosted endpoint on connection and the Bus and incarnation on release', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'connect-clap-aux-return',
                    sourceTrackId: 'keys',
                    busId: 'return',
                    source: { deviceId: 'instrument', instanceId: 'active', layoutWitness: '57', portId: 12 },
                },
                { kind: 'disconnect-clap-aux-return', busId: 'return', engineIncarnation: 'test-incarnation' },
            ],
        });

        expect(wire.commands).toEqual([
            {
                kind: 'connect-clap-aux-return',
                sourceTrackId: 'keys',
                busId: 'return',
                source: { deviceId: 'instrument', instanceId: 'active', layoutWitness: '57', portId: 12 },
            },
            { kind: 'disconnect-clap-aux-return', busId: 'return', engineIncarnation: 'test-incarnation' },
        ]);
    });

    it('keeps the legacy singleton release destinationless', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [{ kind: 'disconnect-clap-aux-return' }],
        });
        expect(wire.commands).toStrictEqual([{ kind: 'disconnect-clap-aux-return' }]);
    });

    it('serializes VST3 auxiliary return connect, stopped disconnect, and rolling live disconnect', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'connect-vst3-aux-return',
                    sourceTrackId: 'keys',
                    busId: 'return',
                    source: {
                        deviceId: 'instrument',
                        instanceId: 'active',
                        layoutWitness: '57',
                        portName: 'Mono Return',
                    },
                },
                { kind: 'disconnect-vst3-aux-return', busId: 'return', engineIncarnation: 'test-incarnation' },
                {
                    kind: 'disconnect-vst3-aux-return',
                    busId: 'return',
                    engineIncarnation: 'test-incarnation',
                    connectedBatch: 6,
                },
            ],
        });

        expect(wire.commands).toEqual([
            {
                kind: 'connect-vst3-aux-return',
                sourceTrackId: 'keys',
                busId: 'return',
                source: {
                    deviceId: 'instrument',
                    instanceId: 'active',
                    layoutWitness: '57',
                    portName: 'Mono Return',
                },
            },
            { kind: 'disconnect-vst3-aux-return', busId: 'return', engineIncarnation: 'test-incarnation' },
            {
                kind: 'disconnect-live-vst3-aux-return',
                busId: 'return',
                engineIncarnation: 'test-incarnation',
                connectedBatch: 6,
            },
        ]);
    });

    it.each([
        { missing: 'busId', expected: { kind: 'disconnect-clap-aux-return', engineIncarnation: 'active-engine' } },
        { missing: 'engineIncarnation', expected: { kind: 'disconnect-clap-aux-return', busId: 'return' } },
    ])('preserves a disconnect missing $missing for native validation', ({ missing, expected }) => {
        const command = {
            kind: 'disconnect-clap-aux-return',
            busId: 'return',
            engineIncarnation: 'active-engine',
        } satisfies AudioGraphCommandBatch['commands'][number];
        expect(Reflect.deleteProperty(command, missing)).toBe(true);

        const wire = serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: [command] });

        expect(wire.commands).toStrictEqual([expected]);
    });

    it('serializes every command kind onto the graph.rs wire spellings', () => {
        const buffer = fakeAudioBuffer(16);
        const batch: AudioGraphCommandBatch = {
            schemaVersion: 1,
            correlation: { appRevision: 3, projectRevision: 'rev-9' },
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'track-1',
                    name: 'Track',
                    state: { gain: 0.8, pan: -31, muted: false, soloGated: true, vcaMultiplier: 0.9 },
                    devices: [
                        {
                            id: 'dev-knead',
                            name: 'Knead',
                            type: 'knead',
                            bypassed: false,
                            parameterValues: { shift_semitones: 3 },
                            // Opaque web-hydrator state: must not cross.
                            deviceState: { blob: Symbol('opaque') },
                        },
                    ],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-bus-strip',
                    busId: 'bus-1',
                    name: 'Bus',
                    state: { gain: 0.9, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                { kind: 'set-track-output', trackId: 'bus-1', target: { kind: 'master' } },
                { kind: 'set-track-output', trackId: 'track-1', target: { kind: 'bus', busId: 'bus-1' } },
                { kind: 'add-send', trackId: 'track-1', busId: 'bus-1', tap: 'pre-fader', level: 0.62 },
                { kind: 'remove-send', trackId: 'track-1', busId: 'bus-1' },
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-ext',
                        name: 'External',
                        type: 'clap-thing',
                        bypassed: true,
                        parameterValues: {},
                        externalPluginId: 'plugin-7',
                        externalInstanceId: 'instance-4',
                    },
                    index: 1,
                },
                { kind: 'remove-device', trackId: 'track-1', deviceId: 'dev-ext' },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 'track-1' },
                    write: { shape: 'ramp-to', value: 0.42, startTime: 0.15, landTime: 0.25 },
                },
                {
                    kind: 'write-device-parameter',
                    target: {
                        kind: 'device-parameter',
                        trackId: 'track-1',
                        deviceId: 'dev-knead',
                        parameterId: 'shift_semitones',
                    },
                    write: { shape: 'step', value: -2, time: 0.5 },
                },
                {
                    kind: 'set-device-parameters',
                    target: { trackId: 'track-1', deviceId: 'dev-knead' },
                    values: { formant_preserve: 1 },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 'track-1',
                        source: { sourceId: 'take-1', buffer },
                        startTime: 0.05,
                        sourceOffsetSeconds: 0.02,
                        durationSeconds: 0.4,
                        playbackRate: 1,
                        gain: 0.7,
                        fade: {
                            fadeIn: { reachesFullAt: 0.11 },
                            fadeOut: {},
                            microFadeSeconds: 0.003,
                        },
                    },
                },
                { kind: 'set-transport', playing: true, positionSeconds: 1.5 },
                { kind: 'set-monitor-shadow', shadowed: true },
                { kind: 'set-master-gain', gain: 0.6 },
            ],
        };

        expect(serializeAudioGraphCommandBatch(batch)).toEqual({
            schemaVersion: 1,
            correlation: { appRevision: 3, projectRevision: 'rev-9' },
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'track-1',
                    name: 'Track',
                    state: { gain: 0.8, pan: -31, muted: false, soloGated: true, vcaMultiplier: 0.9 },
                    devices: [
                        {
                            id: 'dev-knead',
                            name: 'Knead',
                            type: 'knead',
                            bypassed: false,
                            parameterValues: { shift_semitones: 3 },
                        },
                    ],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-bus-strip',
                    busId: 'bus-1',
                    name: 'Bus',
                    state: { gain: 0.9, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                { kind: 'set-track-output', trackId: 'bus-1', target: { kind: 'master' } },
                { kind: 'set-track-output', trackId: 'track-1', target: { kind: 'bus', busId: 'bus-1' } },
                { kind: 'add-send', trackId: 'track-1', busId: 'bus-1', tap: 'pre-fader', level: 0.62 },
                { kind: 'remove-send', trackId: 'track-1', busId: 'bus-1' },
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-ext',
                        name: 'External',
                        type: 'clap-thing',
                        bypassed: true,
                        parameterValues: {},
                        externalPluginId: 'plugin-7',
                        externalInstanceId: 'instance-4',
                    },
                    index: 1,
                },
                { kind: 'remove-device', trackId: 'track-1', deviceId: 'dev-ext' },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 'track-1' },
                    write: { shape: 'ramp-to', value: 0.42, startTime: 0.15, landTime: 0.25 },
                },
                {
                    kind: 'write-device-parameter',
                    target: {
                        kind: 'device-parameter',
                        trackId: 'track-1',
                        deviceId: 'dev-knead',
                        parameterId: 'shift_semitones',
                    },
                    write: { shape: 'step', value: -2, time: 0.5 },
                },
                {
                    kind: 'set-device-parameters',
                    trackId: 'track-1',
                    deviceId: 'dev-knead',
                    values: { formant_preserve: 1 },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 'track-1',
                        // The buffer is the web realisation and stays behind.
                        source: { sourceId: 'take-1' },
                        startTime: 0.05,
                        sourceOffsetSeconds: 0.02,
                        durationSeconds: 0.4,
                        playbackRate: 1,
                        gain: 0.7,
                        fade: {
                            fadeIn: { reachesFullAt: 0.11 },
                            fadeOut: {},
                            microFadeSeconds: 0.003,
                        },
                    },
                },
                { kind: 'set-transport', playing: true, positionSeconds: 1.5 },
                { kind: 'set-monitor-shadow', shadowed: true },
                { kind: 'set-master-gain', gain: 0.6 },
            ],
        });
    });

    /**
     * A hosted plugin declares no parameter names. Its parameters are the
     * plugin's own numeric ids, which the producer spells as strings (#3568),
     * and the mapper looks the parameter up by that exact spelling. A
     * serializer that renamed, trimmed or renumbered it would address a
     * parameter the plugin does not have, and the write would be dropped by the
     * engine rather than refused here.
     */
    it('carries a hosted plugin’s numeric parameter id onto the wire exactly as spelled', () => {
        const batch: AudioGraphCommandBatch = {
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-device-parameter',
                    target: {
                        kind: 'device-parameter',
                        trackId: 'track-1',
                        deviceId: 'dev-plugin',
                        parameterId: '7',
                    },
                    write: { shape: 'step', value: 0.25, time: 1.5 },
                },
            ],
        };

        const wire = serializeAudioGraphCommandBatch(batch);

        expect(wire.commands).toEqual([
            {
                kind: 'write-device-parameter',
                target: {
                    kind: 'device-parameter',
                    trackId: 'track-1',
                    deviceId: 'dev-plugin',
                    parameterId: '7',
                },
                write: { shape: 'step', value: 0.25, time: 1.5 },
            },
        ]);
    });

    /**
     * The same flattening as `schedule-midi`, and one more thing the mapper
     * depends on: `values` are the built-in's own native parameter names, which
     * `graph.rs` looks up by their exact spelling. A serializer that renamed,
     * cased or dropped a key would address a parameter the body does not have.
     */
    it('flattens an immediate device-parameter batch onto the graph.rs set-device-parameters spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-device-parameters',
                    target: { trackId: 'track-1', deviceId: 'dev-ferm' },
                    values: { active_layer: 1, cutoff: 0.3, num_layers: 2 },
                },
            ],
        });

        const written = wire.commands[0];
        if (written?.kind !== 'set-device-parameters') {
            throw new Error('the batch must serialize as set-device-parameters');
        }
        expect(written).toEqual({
            kind: 'set-device-parameters',
            trackId: 'track-1',
            deviceId: 'dev-ferm',
            values: { active_layer: 1, cutoff: 0.3, num_layers: 2 },
        });
        // Flattened, not nested: the mirror has no `target` field to read.
        expect(Object.keys(written)).toEqual(['kind', 'trackId', 'deviceId', 'values']);
    });

    /**
     * The same flattening as `set-device-parameters`, and a boolean that must
     * travel as itself: a serializer that coerced the bypass to a presence
     * flag would make "un-bypass" indistinguishable from "no write at all".
     */
    it('flattens a device bypass batch onto the graph.rs set-device-bypass spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-device-bypass',
                    target: { trackId: 'track-1', deviceId: 'dev-knead' },
                    bypassed: true,
                },
                {
                    kind: 'set-device-bypass',
                    target: { trackId: 'track-1', deviceId: 'dev-knead' },
                    bypassed: false,
                },
            ],
        });

        expect(wire.commands).toEqual([
            { kind: 'set-device-bypass', trackId: 'track-1', deviceId: 'dev-knead', bypassed: true },
            { kind: 'set-device-bypass', trackId: 'track-1', deviceId: 'dev-knead', bypassed: false },
        ]);
        // Flattened, not nested: the mirror has no `target` field to read.
        expect(Object.keys(wire.commands[0] ?? {})).toEqual(['kind', 'trackId', 'deviceId', 'bypassed']);
    });

    /**
     * The same flattening for a live note, and one more thing the mapper turns
     * on: a note carries no timeline position, so every field it does carry is
     * the whole of what the engine has to place it by.
     */
    it('flattens a live note batch onto the graph.rs send-midi-note spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'send-midi-note',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    note: 60,
                    velocity: 100,
                    channel: 5,
                    isNoteOn: true,
                },
            ],
        });

        const sent = wire.commands[0];
        if (sent?.kind !== 'send-midi-note') {
            throw new Error('the batch must serialize as send-midi-note');
        }
        expect(sent).toEqual({
            kind: 'send-midi-note',
            trackId: 'track-1',
            deviceId: 'dev-plugin',
            note: 60,
            velocity: 100,
            channel: 5,
            isNoteOn: true,
        });
        // Flattened, not nested: the mirror has no `target` field to read.
        expect(Object.keys(sent)).toEqual(['kind', 'trackId', 'deviceId', 'note', 'velocity', 'channel', 'isNoteOn']);
    });

    it('carries a live note source voice identity only when one is supplied', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'send-midi-note',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    note: 60,
                    velocity: 100,
                    channel: 5,
                    voiceId: 77,
                    isNoteOn: true,
                },
                {
                    kind: 'send-midi-note',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    note: 60,
                    velocity: 0,
                    channel: 5,
                    isNoteOn: false,
                },
            ],
        });

        expect(wire.commands).toEqual([
            {
                kind: 'send-midi-note',
                trackId: 'track-1',
                deviceId: 'dev-plugin',
                note: 60,
                velocity: 100,
                channel: 5,
                voiceId: 77,
                isNoteOn: true,
            },
            {
                kind: 'send-midi-note',
                trackId: 'track-1',
                deviceId: 'dev-plugin',
                note: 60,
                velocity: 0,
                channel: 5,
                isNoteOn: false,
            },
        ]);
        expect(wire.commands[1]).not.toHaveProperty('voiceId');
    });

    /**
     * A live channel message and a chased one are the same payload under two
     * kinds the engine routes differently: the live one lands at the block
     * head and is the player's, the chased one is stored material a stop owes a
     * lift. The kind is the whole of that difference, so it is pinned per kind,
     * with the message nested exactly as `graph.rs` reads it.
     */
    it.each(['send-midi-channel', 'chase-midi-channel'] as const)(
        'flattens a %s batch onto the graph.rs spelling, keeping the kind and the whole message',
        (kind) => {
            const wire = serializeAudioGraphCommandBatch({
                schemaVersion: 1,
                commands: [
                    {
                        kind,
                        target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                        channel: 5,
                        message: { kind: 'control-change', controller: 64, value: 127 },
                    },
                ],
            });

            const sent = wire.commands[0];
            expect(sent).toEqual({
                kind,
                trackId: 'track-1',
                deviceId: 'dev-plugin',
                channel: 5,
                message: { kind: 'control-change', controller: 64, value: 127 },
            });
            expect(Object.keys(sent ?? {})).toEqual(['kind', 'trackId', 'deviceId', 'channel', 'message']);
        }
    );

    /**
     * A live channel message reaches `graph.rs` under its own kind, which
     * routes it to the engine's live path at the block head, with the message
     * nested exactly as `graph.rs` reads it.
     */
    it('flattens a send-midi-channel batch onto the graph.rs spelling, keeping the kind and the whole message', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'send-midi-channel',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    channel: 5,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
        });

        const sent = wire.commands[0];
        expect(sent).toEqual({
            kind: 'send-midi-channel',
            trackId: 'track-1',
            deviceId: 'dev-plugin',
            channel: 5,
            message: { kind: 'control-change', controller: 64, value: 127 },
        });
        expect(Object.keys(sent ?? {})).toEqual(['kind', 'trackId', 'deviceId', 'channel', 'message']);
    });

    it('sends a release-live-holds batch with only the fields it names, so an absent one means all', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                { kind: 'release-live-holds' },
                { kind: 'release-live-holds', channel: 3 },
                { kind: 'release-live-holds', channel: 0, holds: ['sustain', 'wheel'] },
                { kind: 'release-live-holds', holds: ['soft'] },
            ],
        });

        expect(wire.commands).toEqual([
            { kind: 'release-live-holds' },
            { kind: 'release-live-holds', channel: 3 },
            { kind: 'release-live-holds', channel: 0, holds: ['sustain', 'wheel'] },
            { kind: 'release-live-holds', holds: ['soft'] },
        ]);
        expect(Object.keys(wire.commands[0] ?? {})).toEqual(['kind']);
        expect(Object.keys(wire.commands[2] ?? {})).toEqual(['kind', 'channel', 'holds']);
    });

    /**
     * The same flattening for a live controller, and the field the wire cannot
     * get wrong: the position travels as the raw 7-bit byte, because the
     * engine's Grand Boule body divides a damper position by full scale
     * itself.
     */
    it('flattens a live controller batch onto the graph.rs send-midi-control spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'send-midi-control',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    controller: 64,
                    value: 96,
                    channel: 5,
                },
            ],
        });

        const sent = wire.commands[0];
        if (sent?.kind !== 'send-midi-control') {
            throw new Error('the batch must serialize as send-midi-control');
        }
        expect(sent).toEqual({
            kind: 'send-midi-control',
            trackId: 'track-1',
            deviceId: 'dev-plugin',
            controller: 64,
            value: 96,
            channel: 5,
        });
        // Flattened, not nested: the mirror has no `target` field to read.
        expect(Object.keys(sent)).toEqual(['kind', 'trackId', 'deviceId', 'controller', 'value', 'channel']);
    });

    /**
     * The contract nests the strip and the device in a target; `graph.rs` reads
     * them as the variant's own fields. That flattening is the whole of what
     * this serializer does for the command, so it is stated as literals.
     */
    it('flattens a scheduled note batch onto the graph.rs schedule-midi spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-midi',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    probabilitySeed: 0xdecafbad,
                    notes: [
                        {
                            time: 0.25,
                            note: 60,
                            velocity: 100,
                            channel: 1,
                            isNoteOn: true,
                            probability: 0.5,
                            clipIdHash: 11,
                            eventIdHash: 22,
                            absoluteOccurrenceIndex: 33,
                        },
                        // Everything optional left unstated: absence is the
                        // contract's "always plays", and it must stay absent.
                        { time: 0.5, note: 60, velocity: 0, channel: 1, isNoteOn: false },
                    ],
                },
            ],
        });

        const scheduled = wire.commands[0];
        if (scheduled?.kind !== 'schedule-midi') {
            throw new Error('the batch must serialize as schedule-midi');
        }
        expect(scheduled).toEqual({
            kind: 'schedule-midi',
            trackId: 'track-1',
            deviceId: 'dev-plugin',
            // A project value: one per command, never one per note.
            probabilitySeed: 0xdecafbad,
            notes: [
                {
                    time: 0.25,
                    note: 60,
                    velocity: 100,
                    channel: 1,
                    isNoteOn: true,
                    probability: 0.5,
                    clipIdHash: 11,
                    eventIdHash: 22,
                    absoluteOccurrenceIndex: 33,
                },
                { time: 0.5, note: 60, velocity: 0, channel: 1, isNoteOn: false },
            ],
        });
        // `toEqual` reads an explicit `undefined` as absence; the mirror does
        // not, so the keys themselves are what say the optionals stayed off.
        expect(Object.keys(scheduled.notes[1] ?? {})).toEqual(['time', 'note', 'velocity', 'channel', 'isNoteOn']);
    });

    it('carries a stated articulation onto the wire and leaves an unstated one off', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-midi',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    probabilitySeed: 0xdecafbad,
                    notes: [
                        { time: 0.25, note: 60, velocity: 100, channel: 0, isNoteOn: true, articulationId: 10 },
                        { time: 0.5, note: 60, velocity: 0, channel: 0, isNoteOn: false },
                    ],
                },
            ],
        });

        const scheduled = wire.commands[0];
        if (scheduled?.kind !== 'schedule-midi') {
            throw new Error('the batch must serialize as schedule-midi');
        }
        expect(scheduled.notes[0]).toHaveProperty('articulationId', 10);
        // The key itself: the mapper reads an absent articulation as the
        // device's own current one, which a stated `undefined` is not.
        expect(scheduled.notes[1]).not.toHaveProperty('articulationId');
    });

    it('carries a channel message onto the wire as its time, channel and message alone (#7297)', () => {
        const message = { kind: 'pitch-bend', value: 12_288 } as const;
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-midi',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    probabilitySeed: 0xdecafbad,
                    notes: [{ time: 0.25, channel: 3, message }],
                },
            ],
        });

        const scheduled = wire.commands[0];
        if (scheduled?.kind !== 'schedule-midi') {
            throw new Error('the batch must serialize as schedule-midi');
        }
        // `graph.rs` tells a channel message from a note by shape and refuses
        // unknown fields on it, so no note field may ride along.
        expect(scheduled.notes).toEqual([{ time: 0.25, channel: 3, message }]);
        expect(Object.keys(scheduled.notes[0] ?? {})).toEqual(['time', 'channel', 'message']);
    });

    it('carries a clear-midi window onto the wire with an open end left null', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'clear-midi',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    fromTime: 1,
                    toTime: 2,
                },
                {
                    kind: 'clear-midi',
                    target: { trackId: 'track-1', deviceId: 'dev-plugin' },
                    fromTime: 0,
                    // The end of the store, which is what clears it whole.
                    toTime: null,
                },
            ],
        });

        expect(wire.commands).toEqual([
            { kind: 'clear-midi', trackId: 'track-1', deviceId: 'dev-plugin', fromTime: 1, toTime: 2 },
            { kind: 'clear-midi', trackId: 'track-1', deviceId: 'dev-plugin', fromTime: 0, toTime: null },
        ]);
    });

    it('leaves an absent correlation absent — absence is meaningful in the contract', () => {
        const wire = serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: [] });

        expect('correlation' in wire).toBe(false);
    });

    it('keeps an absent fade side absent and a time-less side empty, never invented', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 'track-1',
                        source: { sourceId: 'take-1' },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: 0.5,
                        playbackRate: 1,
                        gain: 1,
                        // No fadeIn: this playback continues an unbroken sound.
                        fade: { fadeOut: {}, microFadeSeconds: 0 },
                    },
                },
            ],
        });

        expect(wire.commands[0]).toEqual({
            kind: 'schedule-clip',
            playback: {
                trackId: 'track-1',
                source: { sourceId: 'take-1' },
                startTime: 0,
                sourceOffsetSeconds: 0,
                durationSeconds: 0.5,
                playbackRate: 1,
                gain: 1,
                fade: { fadeOut: {}, microFadeSeconds: 0 },
            },
        });
    });

    it('serializes fractional fade intervals with clean keys and preserved playback scope', () => {
        const fadeIn = { startTime: -0.125, endTime: 0.25, startGain: 0.2, endGain: 0.8, extra: 'discard' };
        const fadeOut = { startTime: 0.5, endTime: 1.125, startGain: 0.9, endGain: 0.1, extra: 'discard' };
        const window = { fromFrame: 0, toFrame: 24000, atFrame: 48000, sampleRate: 48000 };
        const playback = {
            trackId: 'track-1',
            source: { sourceId: 'take-1' },
            startTime: 1,
            sourceOffsetSeconds: 0.5,
            durationSeconds: 1,
            playbackRate: 1,
            gain: 0.75,
            passScope: 'after-wrap' as const,
            window,
        };
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-clip',
                    playback: {
                        ...playback,
                        fade: { fadeOut: { beginsAt: 1.75 }, microFadeSeconds: 0.003, fractionalIntervals: { fadeIn } },
                    },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        ...playback,
                        fade: { fadeIn: {}, microFadeSeconds: 0, fractionalIntervals: { fadeIn, fadeOut } },
                    },
                },
            ],
        });
        const cleanIn = { startTime: -0.125, endTime: 0.25, startGain: 0.2, endGain: 0.8 };
        const cleanOut = { startTime: 0.5, endTime: 1.125, startGain: 0.9, endGain: 0.1 };
        expect(wire).toEqual({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'schedule-clip',
                    playback: {
                        ...playback,
                        fade: {
                            fractionalIntervals: {
                                legacy: { fadeOut: { beginsAt: 1.75 }, microFadeSeconds: 0.003 },
                                fadeIn: cleanIn,
                            },
                        },
                    },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        ...playback,
                        fade: {
                            fractionalIntervals: {
                                legacy: { fadeIn: {}, microFadeSeconds: 0 },
                                fadeIn: cleanIn,
                                fadeOut: cleanOut,
                            },
                        },
                    },
                },
            ],
        });
    });

    it('carries a stated clip pass scope and a clip clear onto the graph.rs spellings, and leaves no scope unstated', () => {
        const playback = {
            trackId: 'track-1',
            source: { sourceId: 'take-1' },
            startTime: 2.25,
            sourceOffsetSeconds: 0,
            durationSeconds: 0.25,
            playbackRate: 1,
            gain: 1,
            fade: { microFadeSeconds: 0 },
        };
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                { kind: 'clear-clips', trackId: 'track-1' },
                { kind: 'schedule-clip', playback: { ...playback, passScope: 'after-wrap' } },
                { kind: 'schedule-clip', playback: { ...playback, passScope: 'entry-pass' } },
                { kind: 'schedule-clip', playback },
            ],
        });

        expect(wire.commands.slice(0, 3)).toEqual([
            { kind: 'clear-clips', trackId: 'track-1' },
            { kind: 'schedule-clip', playback: { ...playback, passScope: 'after-wrap' } },
            { kind: 'schedule-clip', playback: { ...playback, passScope: 'entry-pass' } },
        ]);
        // Absent is every pass on the Rust side, so the key must not appear.
        const unscoped = wire.commands[3];
        expect(unscoped?.kind === 'schedule-clip' && 'passScope' in unscoped.playback).toBe(false);
    });

    it('carries a clip window onto the graph.rs spelling beside the parent fields, and leaves no window unstated', () => {
        const playback = {
            trackId: 'track-1',
            source: { sourceId: 'take-1' },
            startTime: 2.25,
            sourceOffsetSeconds: 0.5,
            durationSeconds: 1,
            playbackRate: 1.25,
            gain: 0.5,
            fade: { fadeIn: { reachesFullAt: 2.5 }, fadeOut: { beginsAt: 3 }, microFadeSeconds: 0.002 },
        };
        const window = { fromFrame: 12_000, toFrame: 36_000, atFrame: 96_000, sampleRate: 48_000 };
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                { kind: 'schedule-clip', playback: { ...playback, passScope: 'after-wrap', window } },
                { kind: 'schedule-clip', playback },
            ],
        });

        expect(wire.commands[0]).toEqual({
            kind: 'schedule-clip',
            playback: { ...playback, passScope: 'after-wrap', window },
        });
        const whole = wire.commands[1];
        expect(whole?.kind === 'schedule-clip' && 'window' in whole.playback).toBe(false);
    });

    it('refuses a windowed schedule-clip carrying a gain envelope', () => {
        expect(() =>
            serializeAudioGraphCommandBatch({
                schemaVersion: 1,
                commands: [
                    {
                        kind: 'schedule-clip',
                        playback: {
                            trackId: 'track-1',
                            source: { sourceId: 'take-1' },
                            startTime: 0,
                            sourceOffsetSeconds: 0,
                            durationSeconds: 0.5,
                            playbackRate: 1,
                            gain: 1,
                            envelope: [{ timeSec: 0, gain: 0.5 }],
                            fade: { microFadeSeconds: 0 },
                            window: { fromFrame: 0, toFrame: 100, atFrame: 0, sampleRate: 48_000 },
                        },
                    },
                ],
            })
        ).toThrow('gain envelope cannot cross the native wire');
    });

    /**
     * The bank key is the one device field that is neither project truth nor a
     * parameter: `map_device` looks the staged material up under it, and
     * `DevicePayload` reads it by this exact spelling.
     */
    it('carries a device bank key onto the graph.rs sampleBankKey spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-levain',
                        name: 'Levain',
                        type: 'levain',
                        bypassed: false,
                        parameterValues: { master_gain: 0.8 },
                        sampleBankKey: 'levain:violin-1',
                    },
                    index: 0,
                },
            ],
        });

        const inserted = wire.commands[0];
        if (inserted?.kind !== 'insert-device') {
            throw new Error('the batch must serialize as insert-device');
        }
        expect(inserted.device).toEqual({
            id: 'dev-levain',
            name: 'Levain',
            type: 'levain',
            bypassed: false,
            parameterValues: { master_gain: 0.8 },
            sampleBankKey: 'levain:violin-1',
        });
    });

    it('omits the bank key for a device built from its own record', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-knead',
                        name: 'Knead',
                        type: 'knead',
                        bypassed: false,
                        parameterValues: {},
                    },
                    index: 0,
                },
            ],
        });

        const inserted = wire.commands[0];
        if (inserted?.kind !== 'insert-device') {
            throw new Error('the batch must serialize as insert-device');
        }
        // Omitted, not `undefined`: the payload stays exactly what the engine
        // took before banks existed.
        expect(Object.keys(inserted.device)).toEqual(['id', 'name', 'type', 'bypassed', 'parameterValues']);
    });

    /**
     * A Bacteria device's modulation-assignment table, the other field that is
     * neither project truth nor a parameter (#4685 slice 2): `map_device`
     * reads it by this exact spelling to build the routing into the body.
     */
    it('carries a device modAssignments table onto the wire when set', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-bac',
                        name: 'Bacteria',
                        type: 'bacteria',
                        bypassed: false,
                        parameterValues: { mix: 0.5 },
                        modAssignments: [{ sourceId: 0, targetParam: 1, amount: 0.9 }],
                    },
                    index: 0,
                },
            ],
        });

        const inserted = wire.commands[0];
        if (inserted?.kind !== 'insert-device') {
            throw new Error('the batch must serialize as insert-device');
        }
        expect(inserted.device).toEqual({
            id: 'dev-bac',
            name: 'Bacteria',
            type: 'bacteria',
            bypassed: false,
            parameterValues: { mix: 0.5 },
            modAssignments: [{ sourceId: 0, targetParam: 1, amount: 0.9 }],
        });
    });

    it('omits modAssignments for a device with no table to carry', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    device: {
                        id: 'dev-bac',
                        name: 'Bacteria',
                        type: 'bacteria',
                        bypassed: false,
                        parameterValues: { mix: 0.5 },
                    },
                    index: 0,
                },
            ],
        });

        const inserted = wire.commands[0];
        if (inserted?.kind !== 'insert-device') {
            throw new Error('the batch must serialize as insert-device');
        }
        expect(Object.keys(inserted.device)).toEqual(['id', 'name', 'type', 'bypassed', 'parameterValues']);
    });

    /**
     * The same flattening as `set-device-parameters`: the contract nests the
     * strip and device in a target, `graph.rs` reads them as the variant's
     * own `trackId`/`deviceId` fields (#4685 slice 2).
     */
    it('flattens a set-device-mod-assignments batch onto the graph.rs spelling', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-device-mod-assignments',
                    target: { trackId: 'track-1', deviceId: 'dev-bac' },
                    assignments: [
                        { sourceId: 0, targetParam: 1, amount: 0.9 },
                        { sourceId: 1, targetParam: 2, amount: -0.4 },
                    ],
                },
            ],
        });

        const written = wire.commands[0];
        if (written?.kind !== 'set-device-mod-assignments') {
            throw new Error('the batch must serialize as set-device-mod-assignments');
        }
        expect(written).toEqual({
            kind: 'set-device-mod-assignments',
            trackId: 'track-1',
            deviceId: 'dev-bac',
            assignments: [
                { sourceId: 0, targetParam: 1, amount: 0.9 },
                { sourceId: 1, targetParam: 2, amount: -0.4 },
            ],
        });
        // Flattened, not nested: the mirror has no `target` field to read.
        expect(Object.keys(written)).toEqual(['kind', 'trackId', 'deviceId', 'assignments']);
    });

    /// #2865 — the native wire has no envelope vocabulary. A playback that
    /// carries one reaching this seam means a producer defect (the native
    /// producers gate envelope-carrying clips back onto Web Audio), and the
    /// honest answer is a refusal the caller can read, never a silently
    /// dropped curve that prints the clip flat.
    it('refuses a schedule-clip carrying a gain envelope rather than dropping it', () => {
        expect(() =>
            serializeAudioGraphCommandBatch({
                schemaVersion: 1,
                commands: [
                    {
                        kind: 'schedule-clip',
                        playback: {
                            trackId: 'track-1',
                            source: { sourceId: 'take-1' },
                            startTime: 0,
                            sourceOffsetSeconds: 0,
                            durationSeconds: 0.5,
                            playbackRate: 1,
                            gain: 1,
                            envelope: [{ timeSec: 0, gain: 10 ** (-12 / 20) }],
                            fade: { microFadeSeconds: 0 },
                        },
                    },
                ],
            })
        ).toThrow('gain envelope cannot cross the native wire');
    });

    it('carries the native lease without turning it into project correlation', () => {
        expect(serializeAudioGraphCommandBatch({ schemaVersion: 1, timelineLease: 'lease-1', commands: [] })).toEqual({
            schemaVersion: 1,
            timelineLease: 'lease-1',
            commands: [],
        });
    });
});

describe('native NAM protocol migration', () => {
    it('keeps the grouped admission field even when the preset needs no constructor resets', () => {
        const command = {
            kind: 'set-grinder-model' as const,
            target: { trackId: 'track', deviceId: 'device' },
            requestId: 'request',
            modelJson: null,
            values: { gain: 9 },
        };
        function encode(resetParameterIds?: readonly string[]) {
            return serializeAudioGraphCommandBatch({
                schemaVersion: 1,
                commands: [{ ...command, resetParameterIds }],
            }).commands[0];
        }

        expect(encode()).not.toHaveProperty('resetParameterIds');
        expect(encode([])).toHaveProperty('resetParameterIds', []);
        expect(encode(['gateAttack'])).toHaveProperty('resetParameterIds', ['gateAttack']);
    });

    it('carries NAM wire v2 and the consumer exact PCM lease and version together', () => {
        const batch: AudioGraphCommandBatch = {
            schemaVersion: 1,
            timelineLease: 'caller-lease',
            correlation: { appRevision: 3, projectRevision: 'project-1' },
            commands: [
                {
                    kind: 'set-grinder-model',
                    target: { trackId: 't', deviceId: 'd' },
                    requestId: 'r',
                    modelJson: '{"architecture":"Linear"}',
                    values: { gain: 3 },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 't',
                        source: { sourceId: 'take-1', buffer: fakeAudioBuffer(16) },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: 0.25,
                        playbackRate: 1,
                        gain: 1,
                        fade: { microFadeSeconds: 0.003 },
                    },
                },
            ],
        };
        const materials = { lease: 'consumer-lease', placements: new Map([[1, { materialVersion: 'publication-7' }]]) };
        expect(serializeAudioGraphCommandBatch(batch, materials)).toEqual({
            schemaVersion: 2,
            timelineLease: 'consumer-lease',
            correlation: { appRevision: 3, projectRevision: 'project-1' },
            commands: [
                {
                    kind: 'set-grinder-model',
                    trackId: 't',
                    deviceId: 'd',
                    requestId: 'r',
                    modelJson: '{"architecture":"Linear"}',
                    values: { gain: 3 },
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 't',
                        source: { sourceId: 'take-1', materialVersion: 'publication-7' },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: 0.25,
                        playbackRate: 1,
                        gain: 1,
                        fade: { microFadeSeconds: 0.003 },
                    },
                },
            ],
        });
        expect(() => serializeAudioGraphCommandBatch(batch, { ...materials, placements: new Map() })).toThrow(
            'Native clip source "take-1" has no exact material version'
        );
    });

    it('uses wire2 for full model and clear operations while keeping app batches at1', () => {
        const batch: AudioGraphCommandBatch = {
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-grinder-model',
                    target: { trackId: 't', deviceId: 'd' },
                    requestId: 'r',
                    modelJson: '{"architecture":"Linear"}',
                    values: { gain: 3 },
                },
            ],
        };
        expect(serializeAudioGraphCommandBatch(batch)).toEqual({
            schemaVersion: 2,
            commands: [
                {
                    kind: 'set-grinder-model',
                    trackId: 't',
                    deviceId: 'd',
                    requestId: 'r',
                    modelJson: '{"architecture":"Linear"}',
                    values: { gain: 3 },
                },
            ],
        });
        expect(serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: [] }).schemaVersion).toBe(1);
    });

    it('serializes set-transport-maps with an explicit loop region or null', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-transport-maps',
                    maps: {
                        tempo: [{ startSeconds: 0, beatsPerMinute: 120 }],
                        timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
                        loopRegion: { enabled: true, startSeconds: 2, endSeconds: 4 },
                    },
                },
                {
                    kind: 'set-transport-maps',
                    maps: {
                        tempo: [{ startSeconds: 0, beatsPerMinute: 90 }],
                        timeSignature: [],
                        loopRegion: null,
                    },
                },
            ],
        });
        expect(wire.commands).toEqual([
            {
                kind: 'set-transport-maps',
                maps: {
                    tempo: [{ startSeconds: 0, beatsPerMinute: 120 }],
                    timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
                    loopRegion: { enabled: true, startSeconds: 2, endSeconds: 4 },
                },
            },
            {
                kind: 'set-transport-maps',
                maps: {
                    tempo: [{ startSeconds: 0, beatsPerMinute: 90 }],
                    timeSignature: [],
                    loopRegion: null,
                },
            },
        ]);
    });

    it('preserves authored loop bounds in a transport map batch', () => {
        const loopRegion = {
            enabled: true,
            startSeconds: 0,
            endSeconds: 4,
            authoredBounds: { startBeat: 0, endBeat: 8 },
        };
        const maps = { tempo: [], timeSignature: [], loopRegion };
        const phaseContinuity = { previousLoopRegion: loopRegion, engineIncarnation: 'engine-id' };
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [{ kind: 'set-transport-maps', maps, phaseContinuity }],
        });
        expect(wire.commands).toEqual([{ kind: 'set-transport-maps', maps, phaseContinuity }]);
    });

    it('pins exact wire JSON for send-audition directOutputMuted, add-send soloGated, and gate parameter targets', () => {
        const wire = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'feeder',
                    name: 'Feeder',
                    state: {
                        gain: 0.8,
                        pan: 0,
                        muted: false,
                        soloGated: false,
                        soloGateAuthoritative: true,
                        directOutputMuted: true,
                        vcaMultiplier: 1,
                    },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                { kind: 'add-send', trackId: 'feeder', busId: 'verb', tap: 'post-fader', level: 0.5 },
                {
                    kind: 'add-send',
                    trackId: 'feeder',
                    busId: 'delay',
                    tap: 'post-fader',
                    level: 0.4,
                    soloGated: true,
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'feeder' },
                    write: { shape: 'step', time: 1.25, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'feeder', busId: 'delay' },
                    write: { shape: 'step', time: 1.25, value: 0 },
                },
            ],
        });

        expect(wire.commands).toStrictEqual([
            {
                kind: 'create-track-strip',
                trackId: 'feeder',
                name: 'Feeder',
                state: {
                    gain: 0.8,
                    pan: 0,
                    muted: false,
                    soloGated: false,
                    soloGateAuthoritative: true,
                    directOutputMuted: true,
                    vcaMultiplier: 1,
                },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
            { kind: 'add-send', trackId: 'feeder', busId: 'verb', tap: 'post-fader', level: 0.5 },
            {
                kind: 'add-send',
                trackId: 'feeder',
                busId: 'delay',
                tap: 'post-fader',
                level: 0.4,
                soloGated: true,
            },
            {
                kind: 'write-parameter',
                target: { kind: 'track-direct-output-gate', trackId: 'feeder' },
                write: { shape: 'step', time: 1.25, value: 0 },
            },
            {
                kind: 'write-parameter',
                target: { kind: 'track-send-solo-gate', trackId: 'feeder', busId: 'delay' },
                write: { shape: 'step', time: 1.25, value: 0 },
            },
        ]);
        expect(wire.commands[1]).not.toHaveProperty('soloGated');
    });
});

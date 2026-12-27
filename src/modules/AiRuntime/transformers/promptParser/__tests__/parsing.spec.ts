import { describe, it, expect, vi, afterEach } from 'vitest';

import { PRESET_ACTIONS } from '../../../models/PresetActions/Registry';
import { type ProjectContext } from '../../../models/ProjectContext';
import { type RuntimeAction } from '../../../models/RuntimeAction';
import { buildPresetContext, tryPresetMatch } from '../parsing';

describe('promptParser parsing', () => {
    describe('buildPresetContext', () => {
        it('builds context correctly from ProjectContext', () => {
            const context: ProjectContext = {
                tempo: 120,
                timeSignature: [4, 4],
                isPlaying: false,
                isRecording: false,
                isLooping: false,
                loopStart: 0,
                loopEnd: 0,
                punchInEnabled: false,
                punchInBeat: 0,
                punchOutBeat: 16,
                metronomeEnabled: false,
                metronomeVolume: 0.5,
                masterGain: 0.8,
                tracks: [
                    {
                        id: 't1',
                        name: 'Vocals',
                        kind: 'audio',
                        muted: false,
                        soloed: false,
                        soloSafe: false,
                        armed: false,
                        gain: 1,
                        pan: 0,
                        automationMode: 'read',
                        clipCount: 1,
                        deviceCount: 0,
                        clips: [{ id: 'c1', name: 'Vox 1', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 }],
                        devices: [],
                    },
                ],
                selectedTrackId: 't1',
                selectedClipId: 'c1',
                selectedClipIds: ['c1'],
                activeView: 'arrange',
                playheadPosition: 0,
            };

            const presetContext = buildPresetContext({
                ...context,
                countInEnabled: true,
                preRollEnabled: false,
            });
            expect(presetContext.selectedTrackId).toBe('t1');
            expect(presetContext.selectedTrackKind).toBe('audio');
            expect(presetContext.selectedClipId).toBe('c1');
            expect(presetContext.selectedClipType).toBe('audio');
            expect(presetContext.trackCount).toBe(1);
            expect(presetContext.countInEnabled).toBe(true);
            expect(presetContext.preRollEnabled).toBe(false);

            const flippedContext = buildPresetContext({
                ...context,
                countInEnabled: false,
                preRollEnabled: true,
            });
            expect(flippedContext.countInEnabled).toBe(false);
            expect(flippedContext.preRollEnabled).toBe(true);
        });
    });

    describe('tryPresetMatch', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it.each(['constructor', 'toString', '__proto__'])(
            'refuses a preset that emits the inherited name %s as an action type',
            (type) => {
                const preset = PRESET_ACTIONS.find((candidate) => candidate.id === 'play');
                if (preset === undefined) {
                    throw new Error('the play preset is missing from the registry');
                }
                const inheritedAction: RuntimeAction = JSON.parse(`{"type":"${type}","payload":{}}`);
                vi.spyOn(preset, 'buildAction').mockReturnValue(inheritedAction);

                expect(
                    tryPresetMatch('start playback', {
                        selectedTrackId: 'track-1',
                        selectedClipId: undefined,
                        selectedClipType: undefined,
                        trackCount: 1,
                    })
                ).toEqual([]);
            }
        );

        it('does not run a clipboard phrase as a duplicate', () => {
            const context = {
                selectedTrackId: 'track-1',
                selectedClipId: 'clip-1',
                selectedClipType: 'audio' as const,
                trackCount: 1,
            };

            expect(tryPresetMatch('copy clip', context)).toEqual([]);
        });

        it('executes only a unique complete label or declared imperative alias', () => {
            const context = {
                selectedTrackId: 'track-1',
                selectedClipId: undefined,
                selectedClipType: undefined,
                trackCount: 1,
            };

            expect(tryPresetMatch('start playback', context)).toEqual([
                { type: 'setPlayback', payload: { playing: true } },
            ]);
            expect(tryPresetMatch('add eq', context)).toEqual([
                { type: 'addDevice', payload: { trackId: 'track-1', deviceType: 'builtin-eq' } },
            ]);
            expect(tryPresetMatch('eq', context)).toEqual([]);
            expect(tryPresetMatch('warm', context)).toEqual([]);
        });

        it('leaves add-automation-lane prompts for the grounded provider path', () => {
            const actions = tryPresetMatch('add automation lane', {
                selectedTrackId: 'track-1',
                selectedClipId: undefined,
                selectedClipType: undefined,
                trackCount: 1,
            });

            expect(actions).toEqual([]);
        });

        it('leaves provider-governed MIDI transforms for exact grounding', () => {
            const context = {
                selectedTrackId: 'track-midi',
                selectedClipId: 'clip-selected',
                selectedClipType: 'midi' as const,
                trackCount: 1,
            };

            expect(tryPresetMatch('quantize', context)).toEqual([]);
            expect(tryPresetMatch('transpose up an octave', context)).toEqual([]);
            expect(tryPresetMatch('invert notes', context)).toEqual([]);
            expect(tryPresetMatch('retrograde notes', context)).toEqual([]);
            expect(tryPresetMatch('quantize note lengths to 1/8 beat', context)).toEqual([]);
            expect(tryPresetMatch('scale all velocities to 50%', context)).toEqual([]);
            expect(tryPresetMatch('set all velocities to 96', context)).toEqual([]);
            expect(tryPresetMatch('enable punch in/out', context)).toEqual([]);
            expect(tryPresetMatch('disable punch in/out', context)).toEqual([]);
        });
    });
});

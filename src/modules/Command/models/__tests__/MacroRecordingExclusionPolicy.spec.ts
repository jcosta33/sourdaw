import { describe, expect, it } from 'vitest';

import { macroRecordingExcludesActionType } from '../MacroRecordingExclusionPolicy';

const EXPECTED = new Set<string>([
    'undo',
    'redo',
    'startMacroRecording',
    'stopMacroRecording',
    'playMacro',
    'deleteMacro',
    'renameMacro',
    'editMidiNotes',
    'insertAutomationLanePoints',
    'recordHostedParameterTouch',
    'setLevainIdentity',
    'setToasterFactoryKit',
    'setToasterMasterGain',
    'setBacteriaFactoryPatch',
    'setCrustFactoryPreset',
    'setGlutenFactoryPreset',
    'setGrinderFactoryPreset',
    'setProofPatchSelection',
    'setAuditionOutput',
    'setClapAuxReturn',
    'editLoopStationSlot',
    'editMixerSnapshot',
    'applyMixerSnapshot',
    'pruneUnreachableYeastRacks',
]);

describe('macroRecordingExcludesActionType', () => {
    it('excludes macro controls, authority-bound MIDI edits, local project edits, audition output, CLAP auxiliary returns, and mixer snapshots', () => {
        const actual = new Set(
            Object.entries(macroRecordingExcludesActionType)
                .filter(([, value]) => value)
                .map(([type]) => type)
        );
        expect(actual).toEqual(EXPECTED);
    });

    it('does not read an inherited name as set', () => {
        expect(Object.hasOwn(macroRecordingExcludesActionType, 'constructor')).toBe(false);
        expect(Object.hasOwn(macroRecordingExcludesActionType, 'toString')).toBe(false);
    });
});

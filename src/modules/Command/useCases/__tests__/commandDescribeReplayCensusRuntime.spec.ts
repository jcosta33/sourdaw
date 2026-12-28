import { afterEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { getExecutableCommandRegistration } from '../getExecutableCommandRegistration';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';

describe('command describe replay census and mutation self-test', () => {
    afterEach(() => {
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
    });

    it('performs runtime describe checks on loop and soloSafe commands', () => {
        clearHandlerRegistry();
        registerProductionCommandHandlers(
            [
                getArrangementHandlers(),
                getAudioRenderingHandlers(),
                getAutomationHandlers(),
                getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
                getMidiNoteTransformHandlers(),
                getChordTrackHandlers(),
                getMidiGrooveHandlers(),
                getProjectHandlers(),
                getTransportHandlers(),
                getYeastHandlers(),
            ],
            { deferSessionRestore: true }
        );

        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 0, isLooping: false });
        const track = {
            ...createTrack({ name: 'Lead', kind: 'audio', withoutDefaultDevice: true }),
            id: 'track-1',
            soloSafe: false,
        };
        trackStore.set({ tracks: [track], selectedTrackId: track.id });

        const transport = getTransportHandlers();
        const arrangement = getArrangementHandlers();
        const contractsByType = new Map(getInternalUndoSessionReplayContracts().map((c) => [c.actionType, c]));

        const setLoopAction = { type: 'setLoopRegion' as const, payload: { startBeat: 2, endBeat: 10 } };
        const setLoopDesc = transport.setLoopRegion.describe(setLoopAction);
        expect(setLoopDesc.inverseAction?.type).toBe('restoreLoopRegion');
        expect(contractsByType.get('restoreLoopRegion')?.validateArguments(setLoopDesc.inverseAction?.payload)).toBe(
            true
        );
        const setLoopEntry: HandlerSessionActionEntry = {
            action: setLoopAction,
            inverseAction: setLoopDesc.inverseAction ?? null,
            redoAction: setLoopDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setLoopRegion').sessionEntryValidator?.(setLoopEntry)).toBe(true);

        const setLoopEnabledAction = { type: 'setLoopEnabled' as const, payload: { enabled: true } };
        const setLoopEnabledDesc = transport.setLoopEnabled.describe(setLoopEnabledAction);
        expect(setLoopEnabledDesc.inverseAction?.type).toBe('restoreLoopRegion');
        const setLoopEnabledEntry: HandlerSessionActionEntry = {
            action: setLoopEnabledAction,
            inverseAction: setLoopEnabledDesc.inverseAction ?? null,
            redoAction: setLoopEnabledDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setLoopEnabled').sessionEntryValidator?.(setLoopEnabledEntry)).toBe(
            true
        );

        const toggleLoopAction = { type: 'toggleLoop' as const };
        const toggleLoopDesc = transport.toggleLoop.describe(toggleLoopAction);
        expect(toggleLoopDesc.inverseAction?.type).toBe('restoreLoopRegion');
        const toggleLoopEntry: HandlerSessionActionEntry = {
            action: toggleLoopAction,
            inverseAction: toggleLoopDesc.inverseAction ?? null,
            redoAction: toggleLoopDesc.redoAction,
        };
        expect(contractsByType.get('toggleLoop')?.validateEntry?.(toggleLoopEntry)).toBe(true);

        const setSoloSafeAction = { type: 'setSoloSafe' as const, payload: { trackId: track.id, soloSafe: true } };
        const setSoloSafeDesc = arrangement.setSoloSafe.describe(setSoloSafeAction);
        expect(setSoloSafeDesc.inverseAction?.type).toBe('restoreSoloSafe');
        expect(contractsByType.get('restoreSoloSafe')?.validateArguments(setSoloSafeDesc.inverseAction?.payload)).toBe(
            true
        );
        const setSoloSafeEntry: HandlerSessionActionEntry = {
            action: setSoloSafeAction,
            inverseAction: setSoloSafeDesc.inverseAction ?? null,
            redoAction: setSoloSafeDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setSoloSafe').sessionEntryValidator?.(setSoloSafeEntry)).toBe(true);

        const toggleSoloSafeAction = { type: 'toggleSoloSafe' as const, payload: { trackId: track.id } };
        const toggleSoloSafeDesc = arrangement.toggleSoloSafe.describe(toggleSoloSafeAction);
        expect(toggleSoloSafeDesc.inverseAction?.type).toBe('restoreSoloSafe');
        const toggleSoloSafeEntry: HandlerSessionActionEntry = {
            action: toggleSoloSafeAction,
            inverseAction: toggleSoloSafeDesc.inverseAction ?? null,
            redoAction: toggleSoloSafeDesc.redoAction,
        };
        expect(contractsByType.get('toggleSoloSafe')?.validateEntry?.(toggleSoloSafeEntry)).toBe(true);
    });
});

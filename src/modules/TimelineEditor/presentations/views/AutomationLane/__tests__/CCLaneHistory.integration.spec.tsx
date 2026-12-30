import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';

import { CCLane } from '../CCLane';

type MidiCC = MidiStoreState['ccByClipId'][string][number];
type RootDocument = { midi?: Pick<MidiStoreState, 'ccByClipId'> };

const CLIP_ID = 'clip-cc-history';

function readControllerPoint(controller: number): MidiCC {
    const point = midiStore.value?.ccByClipId[CLIP_ID]?.find((row) => row.controller === controller);
    if (!point) {
        throw new Error(`Expected a CC ${controller} point`);
    }

    const { id, value, beat, channel } = point;
    return { id, controller, value, beat, channel };
}

function expectControllerRows(expected: MidiCC[]): void {
    const document = getCrdtDoc<RootDocument>('root');
    expect(document).toBeDefined();
    expect(document?.midi?.ccByClipId[CLIP_ID]).toEqual(expected);
    expect(midiStore.value?.ccByClipId[CLIP_ID]).toEqual(expected);
}

describe('CC lane history controller isolation', () => {
    let stopProjectionBridge: () => void;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('CC lane history controller isolation');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores({ resetProjections: true });
        clearUndoHistory();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 148));
    });

    afterEach(() => {
        cleanup();
        flushAutomergeStorageWrites();
        stopProjectionBridge();
        clearUndoHistory();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('keeps CC11 unchanged when a same-beat CC1 edit is undone and redone in the document and store', async () => {
        const scrollRef = { current: null };
        const view = render(
            <CCLane clipId={CLIP_ID} controller={11} beatWidth={40} contentWidth={800} scrollRef={scrollRef} />
        );
        fireEvent.click(screen.getByRole('toolbar', { name: 'CC 11 automation lane' }), {
            clientX: 40,
            clientY: 112,
        });
        act(() => flushAutomergeStorageWrites());
        const expression = readControllerPoint(11);
        expect(expression).toEqual({ id: expect.any(String), controller: 11, value: 32, beat: 1, channel: 0 });
        expectControllerRows([expression]);

        view.rerender(
            <CCLane clipId={CLIP_ID} controller={1} beatWidth={40} contentWidth={800} scrollRef={scrollRef} />
        );
        fireEvent.click(screen.getByRole('toolbar', { name: 'CC 1 automation lane' }), {
            clientX: 40,
            clientY: 80,
        });
        act(() => flushAutomergeStorageWrites());
        const modulation = readControllerPoint(1);
        expect(modulation).toEqual({ id: expect.any(String), controller: 1, value: 64, beat: 1, channel: 0 });
        expect(modulation.id).not.toBe(expression.id);
        expectControllerRows([expression, modulation]);

        fireEvent.click(screen.getByRole('toolbar', { name: 'CC 1 automation lane' }), {
            clientX: 40,
            clientY: 49,
        });
        act(() => flushAutomergeStorageWrites());
        const editedModulation = readControllerPoint(1);
        expect(editedModulation).toEqual({ id: expect.any(String), controller: 1, value: 95, beat: 1, channel: 0 });
        expect(editedModulation.id).not.toBe(modulation.id);
        expectControllerRows([expression, editedModulation]);

        await act(async () => {
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
        });
        expectControllerRows([expression, modulation]);

        await act(async () => {
            await redo();
            flushAutomergeStorageWrites();
        });
        expectControllerRows([expression, editedModulation]);
    });
});

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { createGrooveTemplate } from '#/modules/MIDI/useCases';

import { type YeastState } from '../../../stores/yeastStore';
import { YeastPanel } from '../YeastPanel';

const PANEL_DEVICE_ID = 'yeast-panel-device';

const storeMock = vi.hoisted(() => ({
    yeastState: null as YeastState | null,
    setYeastState: vi.fn(),
}));

vi.mock('../../../stores/yeastStore', () => ({
    yeastStore: {
        get value() {
            return storeMock.yeastState;
        },
        set: storeMock.setYeastState,
        getSnapshot: () => storeMock.yeastState,
        subscribe: () => () => undefined,
        subscribeReact: () => () => undefined,
    },
    // The panel pins its device on mount (issue #2422); these tests drive the
    // store mock directly, so the pin is an observed no-op.
    setActiveYeastDevice: vi.fn(),
    // The panel's device; every rack gesture names it, and the mocked store is its rack.
    getActiveYeastDeviceId: () => PANEL_DEVICE_ID,
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => [PANEL_DEVICE_ID],
    // Groove-assignment reconcile reads the union of every rack; the mocked
    // active rack is the only one these tests carry.
    readAllYeastRacks: () => [storeMock.yeastState ?? { processors: [], uiLevel: 1 }],
    readAllYeastRackEntries: () => [
        { deviceId: PANEL_DEVICE_ID, state: storeMock.yeastState ?? { processors: [], uiLevel: 1 } },
    ],
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
}));

vi.mock('../../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../engine/yeastRuntime')>()),
    applyYeastRuntimeProjection: vi.fn().mockResolvedValue(undefined),
    getYeastRuntimeStatus: vi.fn().mockReturnValue('ready'),
    getYeastRuntimeError: vi.fn().mockReturnValue(undefined),
}));

const GROOVE_PROCESSOR_ID = 'groove-proc-1';
const USER_TEMPLATE_ID = 'user-pocket-1';

function expandGrooveRow(): void {
    fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Groove' }));
}

describe('YeastPanel groove assignment reactivity', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        createGrooveTemplate({
            id: USER_TEMPLATE_ID,
            name: 'User pocket',
            subdivision: '1/16',
            slots: [{ index: 1, timingOffset: 0.2, dynamicsOffset: -0.1 }],
            provenance: { type: 'user', sourceId: 'test' },
        });
        storeMock.yeastState = {
            processors: [{ id: GROOVE_PROCESSOR_ID, type: 'groove', name: 'Groove', bypassed: false }],
            uiLevel: 3,
        };
    });

    afterEach(() => {
        act(() => grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState)));
        storeMock.yeastState = null;
    });

    it('renders straight with no assignment, then follows a store assignment without remount', () => {
        // Regression for the React Compiler defect: the panel derived the
        // assignment via an impure store read that the compiler memoized on
        // processor.id alone, so a later assignment write never re-rendered
        // the combobox (it kept 'groove-straight' and the lifecycle controls
        // never mounted). The derivation must flow through the subscribed
        // groove state instead.
        render(<YeastPanel />);
        expandGrooveRow();
        const combobox = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Groove template' });
        expect(combobox.value).toBe('groove-straight');
        expect(screen.queryByRole('textbox', { name: 'Groove template name' })).not.toBeInTheDocument();

        // The assignment lands while the panel stays mounted.
        act(() => {
            const state = grooveTemplateStore.value;
            grooveTemplateStore.set({
                ...(state ?? defaultGrooveTemplateState),
                assignments: [
                    {
                        consumerType: 'yeast-processor',
                        consumerId: `groove-consumer:yeast-rack:${GROOVE_PROCESSOR_ID}`,
                        templateId: USER_TEMPLATE_ID,
                        amount: 0.5,
                    },
                ],
            });
        });

        expect(combobox.value).toBe(USER_TEMPLATE_ID);
        expect(screen.getByRole('textbox', { name: 'Groove template name' })).toHaveValue('User pocket');
    });

    it('a legacy un-scoped assignment still binds (pre-scoping persisted state)', () => {
        const state = grooveTemplateStore.value;
        grooveTemplateStore.set({
            ...(state ?? defaultGrooveTemplateState),
            assignments: [
                {
                    consumerType: 'yeast-processor',
                    // Pre-scoping builds keyed assignments by the raw id.
                    consumerId: GROOVE_PROCESSOR_ID,
                    templateId: USER_TEMPLATE_ID,
                    amount: 0.5,
                },
            ],
        });

        render(<YeastPanel />);
        expandGrooveRow();
        const combobox = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Groove template' });
        expect(combobox.value).toBe(USER_TEMPLATE_ID);
        expect(screen.getByRole('textbox', { name: 'Groove template name' })).toHaveValue('User pocket');
    });
});

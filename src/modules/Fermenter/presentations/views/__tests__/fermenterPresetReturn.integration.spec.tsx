import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { FermenterPanel } from '../FermenterPanel';

const presetBrowserMock = vi.hoisted(() =>
    vi.fn(
        ({
            userPatches,
            onLoadPreset,
        }: {
            userPatches: Array<{ id: string; name: string; patch?: unknown }>;
            onLoadPreset: (presetId: string) => void;
        }) => (
            <div data-testid="preset-browser">
                {JSON.stringify(userPatches)}
                <button type="button" onClick={() => onLoadPreset('fermenter-init')}>
                    Load Init
                </button>
                <button type="button" onClick={() => onLoadPreset('fermenter-sub-bass')}>
                    Load Sub Bass
                </button>
                <button type="button" onClick={() => onLoadPreset('nonexistent-preset')}>
                    Load Missing
                </button>
            </div>
        )
    )
);
/**
 * Functional knob mock: renders a clickable button addressed by `paramId` that
 * invokes the real `onChange` prop the panel wired up. This lets tests verify the
 * per-section param routing (onParam('oscLevel', v) etc.) without the real
 * pointer-drag machinery. A fixed increment is emitted so the routed value is
 * deterministic and assertable.
 */
const midiLearnRotaryKnobMock = vi.hoisted(() =>
    vi.fn(({ value, onChange, paramId }: { value: number; onChange: (v: number) => void; paramId?: string }) => (
        <button
            type="button"
            data-testid="midi-learn-knob"
            data-paramid={paramId}
            data-value={value}
            onClick={() => onChange(value + 1)}
        >
            knob
        </button>
    ))
);
const setFermenterParamWithAudioMock = vi.hoisted(() => vi.fn());
const selectFermenterFilterChoiceMock = vi.hoisted(() => vi.fn());
const selectFermenterOscillatorEngineMock = vi.hoisted(() => vi.fn());
const loadUserPatchesMock = vi.hoisted(() => vi.fn());
const loadFermenterPatchWithAudioMock = vi.hoisted(() => vi.fn());
const commitFermenterPatchMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const storeState = vi.hoisted<{ value: unknown }>(() => ({ value: null }));

vi.mock('#/infra/store/useStoreSelector', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStoreSelector')>();
    const { fermenterTelemetry } = await import('../../../stores/fermenterTelemetryStore');
    return {
        useStoreSelector: (
            store: unknown,
            selector: (state: unknown) => unknown,
            equality?: (a: unknown, b: unknown) => boolean
        ) =>
            actual.useStoreSelector(
                fermenterTelemetry,
                (state) => selector(store === fermenterTelemetry ? state : storeState.value),
                equality
            ),
    };
});

vi.mock('../../components/PresetBrowser', () => ({
    PresetBrowser: presetBrowserMock,
}));

vi.mock('#/modules/ControlSurface/presentations/views', () => ({
    MidiLearnRotaryKnob: midiLearnRotaryKnobMock,
}));

vi.mock('../../../useCases/user-patches/load-user-patches', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../useCases/user-patches/load-user-patches')>();
    loadUserPatchesMock.mockImplementation(actual.loadUserPatches);
    return { loadUserPatches: loadUserPatchesMock };
});

vi.mock('../../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio', () => ({
    loadFermenterPatchWithAudio: loadFermenterPatchWithAudioMock,
}));

vi.mock('../../../useCases/commitFermenterPatch', () => ({
    commitFermenterPatch: commitFermenterPatchMock,
}));

vi.mock('../../../useCases/fermenterParamBridge/setFermenterParamWithAudio', () => ({
    setFermenterParamWithAudio: setFermenterParamWithAudioMock,
}));

vi.mock('../../../useCases/selectFermenterFilterChoice', () => ({
    selectFermenterFilterChoice: selectFermenterFilterChoiceMock,
}));

vi.mock('../../../useCases/selectFermenterOscillatorEngine', () => ({
    selectFermenterOscillatorEngine: selectFermenterOscillatorEngineMock,
}));

function makeState(overrides: Record<string, unknown> = {}) {
    return {
        'fermenter-1': {
            patch: { ...DEFAULT_PATCH, ...overrides },
            activeVoices: 3,
            uiLevel: 1,
            ...overrides,
        },
    };
}

function renderPanel(deviceId = 'fermenter-1') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <FermenterPanel deviceId={deviceId} />
        </QueryClientProvider>
    );
}

describe('Fermenter preset return', () => {
    it('returns from presets to the selected editor tab and keeps keyboard navigation available', () => {
            storeState.value = makeState();
            renderPanel();

            const tabs = screen.getByRole('tablist', { name: 'Fermenter sections' });
            const filter = within(tabs).getByRole('tab', { name: 'Filter' });
            fireEvent.click(filter);

            const browser = screen.getByRole('complementary', { name: 'Preset bench' });
            const revealBench = vi.fn();
            Object.defineProperty(browser, 'scrollIntoView', { value: revealBench });
            fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
            expect(browser).toHaveFocus();
            expect(revealBench).toHaveBeenCalledOnce();
            fireEvent.click(within(browser).getByRole('button', { name: 'Load Init' }));

            const revealFilter = vi.fn();
            Object.defineProperty(filter, 'scrollIntoView', { value: revealFilter });
            const editor = screen.getByRole('button', { name: 'Editor' });
            editor.focus();
            fireEvent.click(editor);

            expect(filter).toHaveFocus();
            expect(filter).toHaveAttribute('aria-selected', 'true');
            expect(revealFilter).toHaveBeenCalledOnce();
            expect(screen.getByRole('tabpanel', { name: 'Filter' })).toBeInTheDocument();

            fireEvent.keyDown(filter, { key: 'ArrowRight' });
            expect(within(tabs).getByRole('tab', { name: 'Envelopes' })).toHaveFocus();
        });

});

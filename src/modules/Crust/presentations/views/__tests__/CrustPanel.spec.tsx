import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
}));

import { CRUST_OVERSAMPLE_FACTORS, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustStore, crustMeterStore, type CrustInstanceState, updateCrustMeters } from '../../../stores/crustStore';
import * as gestureUseCase from '../../../useCases/createCrustParameterGesture';
import { CrustPanel } from '../CrustPanel';

const useCaseMocks = vi.hoisted(() => ({
    resetCrustPanelMeters: vi.fn(),
    resetCrustTruePeakIndicator: vi.fn(),
    setCrustParamWithAudio: vi.fn(),
    hydrateCrustPatchFromProject: vi.fn(),
    setCrustStreamingPreset: vi.fn(),
    getAudioSampleRate: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: useCaseMocks.getAudioSampleRate,
}));

vi.mock('../../../useCases/setCrustStreamingPreset', () => ({
    setCrustStreamingPreset: useCaseMocks.setCrustStreamingPreset,
}));

vi.mock('../../../useCases/crustParamBridge/setCrustParamWithAudio', () => ({
    setCrustParamWithAudio: useCaseMocks.setCrustParamWithAudio,
}));

vi.mock('../../../useCases/crustParamBridge/hydrateCrustPatchFromProject', () => ({
    hydrateCrustPatchFromProject: useCaseMocks.hydrateCrustPatchFromProject,
}));

vi.mock('../../../useCases/resetCrustPanelMeters', () => ({
    resetCrustPanelMeters: useCaseMocks.resetCrustPanelMeters,
}));

vi.mock('../../../useCases/resetCrustTruePeakIndicator', () => ({
    resetCrustTruePeakIndicator: useCaseMocks.resetCrustTruePeakIndicator,
}));

// Readings arrive through the real meter store, which the panel subscribes to.
// useStore is mocked so each case can hand CrustPanel an exact instances map
// and observe what the view derives from it. Any other store (e.g. the track
// state the hydration effect reads) falls back to its supplied default so the
// subtree still renders.
let crustInstancesForTest: Record<string, CrustInstanceState> = {};
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultValue: unknown) => {
        if (store === crustStoreRef.current) {
            return crustInstancesForTest;
        }
        return defaultValue;
    },
}));

// crustStore identity is needed inside the mock factory, which is hoisted above
// the import; reference it lazily through a holder.
const crustStoreRef: { current: unknown } = { current: undefined };

/** The output level as the panel tells it to a screen reader. */
function outputMeter(): HTMLElement {
    return screen.getByRole('meter', { name: 'Processed peak' });
}

function wall(): HTMLElement {
    return screen.getByRole('group', { name: /^Output level over the last four seconds/ });
}

function instanceWith(patchPartial: Partial<typeof DEFAULT_CRUST_PATCH>): CrustInstanceState {
    return { patch: { ...DEFAULT_CRUST_PATCH, ...patchPartial } };
}

/** Stands in for the panel's gesture, so a case sees what the panel starts and writes through it. */
function spyOnGesture() {
    const start = vi.fn(() => 1);
    const change = vi.fn(() => Promise.resolve());
    vi.spyOn(gestureUseCase, 'createCrustParameterGesture').mockReturnValueOnce({
        start,
        change,
        isCurrent: () => true,
        settle: () => Promise.resolve(),
        cancel: () => undefined,
        dispose: () => undefined,
    });
    return { start, change };
}

async function chooseTarget(name: RegExp): Promise<void> {
    fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name }));
}

describe('CrustPanel', () => {
    afterEach(() => vi.restoreAllMocks());
    beforeEach(() => {
        vi.clearAllMocks();
        crustStoreRef.current = crustStore;
        crustInstancesForTest = {};
        useCaseMocks.getAudioSampleRate.mockReturnValue(48_000);
        crustStore.set({});
        crustMeterStore.set({});
    });

    it('closes the target menu on the first Escape and returns focus before the host handles another', async () => {
        const name = 'Loudness target: Spotify / Apple Music, -14 LUFS';
        const outerEscape = vi.fn();
        render(
            <div onKeyDown={(event) => event.key === 'Escape' && outerEscape()}>
                <CrustPanel deviceId="crust-1" />
            </div>
        );
        const trigger = screen.getByRole('button', { name });
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, { key: 'Enter' });
        const [option] = within(screen.getByRole('menu', { name })).getAllByRole('menuitemradio');
        act(() => option?.focus());
        expect(option).toHaveFocus();

        fireEvent.keyDown(screen.getByRole('menu', { name }), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(outerEscape).not.toHaveBeenCalled();
        fireEvent.keyDown(trigger, { key: 'Escape' });
        expect(outerEscape).toHaveBeenCalledTimes(1);
    });

    it('keeps the focus inside the open target menu', () => {
        render(<CrustPanel deviceId="crust-1" />);
        const reset = screen.getByRole('button', { name: 'Reset peak' });
        fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });
        const menu = screen.getByRole('menu');

        act(() => reset.focus());

        expect(menu.contains(document.activeElement)).toBe(true);
    });

    it('carries Tab round inside the open preset list, both ways', () => {
        render(<CrustPanel deviceId="crust-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        const list = within(screen.getByRole('dialog', { name: 'Crust presets' }));
        const search = list.getByRole('searchbox', { name: 'Search Crust presets' });
        const lastRow = list.getByRole('button', { name: 'Warm Analog' });

        act(() => lastRow.focus());
        fireEvent.keyDown(lastRow, { key: 'Tab' });

        expect(search).toHaveFocus();
        fireEvent.keyDown(search, { key: 'Tab', shiftKey: true });
        expect(lastRow).toHaveFocus();
    });

    it('delegates a Target selection once without a separate ceiling gesture', async () => {
        const { start, change } = spyOnGesture();
        const accepted = Promise.withResolvers<boolean>();
        useCaseMocks.setCrustStreamingPreset.mockReturnValue(accepted.promise);
        render(<CrustPanel deviceId="crust-1" />);

        await chooseTarget(/Amazon Music/);

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'amazon');
        expect(start).not.toHaveBeenCalled();
        expect(change).not.toHaveBeenCalled();
        await act(async () => accepted.resolve(true));
        expect(start).not.toHaveBeenCalled();
        expect(change).not.toHaveBeenCalled();
    });

    it('leaves the ceiling alone when the target is refused', async () => {
        const { change } = spyOnGesture();
        useCaseMocks.setCrustStreamingPreset.mockResolvedValue(false);
        render(<CrustPanel deviceId="crust-1" />);

        await chooseTarget(/Amazon Music/);
        await act(async () => Promise.resolve());

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'amazon');
        expect(change).not.toHaveBeenCalled();
    });

    it('lists loudness figures for every target but Custom, which sets neither', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });

        expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual([
            'Spotify / Apple Music−14 LUFS · TP −1.0',
            'YouTube−14 LUFS · TP −1.0',
            'Tidal−14 LUFS · TP −1.0',
            'Amazon Music−14 LUFS · TP −2.0',
            'EBU R128−23 LUFS · TP −1.0',
            'ATSC A/85 (US TV)−24 LUFS · TP −2.0',
            'CD Master−9 LUFS · TP −0.1',
            'Club / Dance−8 LUFS · TP −0.3',
            'Hi-Fi Streaming−12 LUFS · TP −1.0',
            'Custom…',
        ]);
    });

    it('leaves the ceiling alone for the Custom target', async () => {
        const { change } = spyOnGesture();
        useCaseMocks.setCrustStreamingPreset.mockResolvedValue(true);
        render(<CrustPanel deviceId="crust-1" />);

        await chooseTarget(/Custom/);
        await act(async () => Promise.resolve());

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'custom');
        expect(change).not.toHaveBeenCalled();
    });

    it('tells a screen reader the output is below the meter floor before any reading', () => {
        render(<CrustPanel deviceId="crust-1" />);

        expect(outputMeter()).toHaveAttribute('aria-valuetext', 'Below meter floor');
        expect(outputMeter()).toHaveAttribute('aria-valuenow', '-60');
    });

    it('names a reading under the meter floor with its own figure, not the floor', () => {
        render(<CrustPanel deviceId="crust-1" />);

        act(() => updateCrustMeters('crust-1', { outputDb: -84 }));

        expect(outputMeter()).toHaveAttribute('aria-valuetext', '−84.0 dBFS');
    });

    it('opens on the readings the store already holds', () => {
        updateCrustMeters('crust-1', { outputDb: -12, lufsShortTerm: -9, lra: 7.5 });

        render(<CrustPanel deviceId="crust-1" />);

        expect(outputMeter()).toHaveAttribute('aria-valuetext', '−12.0 dBFS');
        expect(within(wall()).getByText('−9.0')).toBeInTheDocument();
        expect(within(wall()).getByText('7.5 LU')).toBeInTheDocument();
    });

    it('draws no target figure for the custom preset, matching its skipped ceiling write', () => {
        // 'custom' labels itself "Custom" and skips the ceiling write, so the screen must not show the −14 its
        // row carries, nor an excess over it.
        crustInstancesForTest = { 'crust-1': instanceWith({ streamingPreset: 'custom' }) };
        updateCrustMeters('crust-1', { lufsShortTerm: -7 });

        render(<CrustPanel deviceId="crust-1" />);

        expect(within(wall()).queryByText('−14 LUFS')).toBeNull();
        expect(wall().querySelector('[data-slot="loudness-target"]')).toBeNull();
        expect(within(wall()).getByText('Over target').nextElementSibling).toHaveTextContent('—');
    });

    it('draws the chosen preset’s target figure and the excess over it', () => {
        crustInstancesForTest = { 'crust-1': instanceWith({ streamingPreset: 'ebu_r128' }) };
        updateCrustMeters('crust-1', { lufsShortTerm: -20 });

        render(<CrustPanel deviceId="crust-1" />);

        expect(within(wall()).getByText('−23 LUFS')).toBeInTheDocument();
        expect(within(wall()).getByText('Over target').nextElementSibling).toHaveTextContent('3.0 dB');
    });

    it('renders its own device’s patch, never another instance’s (#3672)', () => {
        // Crust A pushed its ceiling to -1.5; B's own saved value is the
        // default -0.3. Opening B must read B's own patch.
        crustInstancesForTest = {
            'crust-a': instanceWith({ ceiling: -1.5 }),
            'crust-b': instanceWith({ ceiling: DEFAULT_CRUST_PATCH.ceiling }),
        };

        render(<CrustPanel deviceId="crust-b" />);

        expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(
            DEFAULT_CRUST_PATCH.ceiling
        );
        expect(screen.getAllByText('Ceiling')).toHaveLength(1);
        expect(screen.getByText('dBTP')).toBeInTheDocument();
    });

    it('renders its own device’s meters even after another instance ticked (#3672)', () => {
        crustInstancesForTest = {
            'crust-a': instanceWith({}),
            'crust-b': instanceWith({}),
        };
        updateCrustMeters('crust-b', { outputDb: -30 });
        render(<CrustPanel deviceId="crust-b" />);

        act(() => updateCrustMeters('crust-a', { outputDb: -12 }));

        // B's panel shows B's frame, not the -12 A emitted.
        expect(outputMeter()).toHaveAttribute('aria-valuetext', '−30.0 dBFS');
    });

    it('hydrates the visible patch from the project before first paint of the effect run', () => {
        // The hydration effect runs on mount with the panel's own device id.
        crustInstancesForTest = { 'crust-1': instanceWith({}) };
        render(<CrustPanel deviceId="crust-1" />);

        expect(useCaseMocks.hydrateCrustPatchFromProject).toHaveBeenCalledWith('crust-1');
    });

    it('opens in Limiter with every control on one sheet, through patch and meter updates', () => {
        crustInstancesForTest = { 'crust-1': instanceWith({ uiLevel: 5 }) };
        const panel = render(<CrustPanel deviceId="crust-1" />);
        expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
        const expectEveryControl = () => {
            for (const name of ['Attack auto', 'Release auto', 'High-pass', 'Saturation', 'True peak']) {
                expect(screen.getByRole('button', { name }), name).toBeVisible();
            }
            for (const name of ['Lookahead', 'Link transients', 'Frequency', 'Drive', 'Mix']) {
                expect(screen.getByRole('slider', { name }), name).toBeVisible();
            }
            for (const name of ['Push, input gain', 'Ceiling, output level']) {
                expect(screen.getByRole('slider', { name }), name).toBeVisible();
            }
            expect(screen.getByRole('button', { name: 'Reset peak' })).toBeVisible();
            expect(screen.getByRole('group', { name: 'Limiter algorithm' })).toBeVisible();
            expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toBeVisible();
            expect(screen.queryByRole('combobox', { name: 'Crust section' })).toBeNull();
        };
        expectEveryControl();

        crustInstancesForTest = { 'crust-1': instanceWith({ uiLevel: 1, name: 'Punchy Bus' }) };
        act(() => updateCrustMeters('crust-1', { lufsShortTerm: -7 }));
        panel.rerender(<CrustPanel deviceId="crust-1" />);

        expectEveryControl();
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('keeps the Routing view through patch and meter updates', () => {
        const panel = render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));
        crustInstancesForTest = { 'crust-1': instanceWith({ style: 'loud', algorithm: 'wall', uiLevel: 1 }) };
        act(() => updateCrustMeters('crust-1', { lufsShortTerm: -9 }));
        panel.rerender(<CrustPanel deviceId="crust-1" />);

        expect(screen.getByRole('tab', { name: 'Routing' })).toHaveAttribute('aria-selected', 'true');
        const view = within(screen.getByRole('tabpanel', { name: 'Routing' }));
        expect(view.getByRole('button', { name: 'Loud' })).toHaveAttribute('aria-pressed', 'true');
        expect(view.getByRole('group', { name: 'Bands' })).toBeVisible();
        expect(screen.queryByRole('slider', { name: 'Push, input gain' })).toBeNull();
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('draws the Routing splits at the session sample rate', () => {
        // 45% of 8 kHz is where the engine holds the top split.
        useCaseMocks.getAudioSampleRate.mockReturnValue(8_000);
        crustInstancesForTest = { 'crust-1': instanceWith({ multiBand: '5band' }) };
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));

        const name = '5 bands, split at 32 Hz, 80 Hz, 2 kHz and 3.6 kHz';
        expect(screen.getByRole('img', { name })).toBeInTheDocument();
    });

    it('keeps the moved Routing hit for as long as the window is open, and writes nothing for it', () => {
        render(<CrustPanel deviceId="crust-1" />);
        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Frequency of the hit' }), { key: 'PageUp' });

        fireEvent.click(screen.getByRole('tab', { name: 'Limiter' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));

        const moved = screen.getByRole('slider', { name: 'Frequency of the hit' });
        expect(moved).toHaveAttribute('aria-valuetext', '400 Hz');
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('keeps saturation on the existing parameter carrier', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: 'Saturation' }));
        expect(useCaseMocks.setCrustParamWithAudio).toHaveBeenCalledWith('crust-1', 'satEnabled', true);
    });

    it('should route Reset peak through the panel meter and true peak use cases with the device id', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: 'Reset peak' }));

        expect(useCaseMocks.resetCrustPanelMeters).toHaveBeenCalledExactlyOnceWith('crust-1');
        expect(useCaseMocks.resetCrustTruePeakIndicator).toHaveBeenCalledExactlyOnceWith('crust-1');
    });

    it('offers a key for every oversampling factor the engine builds a stage for', () => {
        // Enumerated from the model's list rather than retyped, so a factor the
        // panel fails to render fails here.
        render(<CrustPanel deviceId="crust-1" />);
        const group = within(screen.getByRole('group', { name: 'Oversampling' }));

        for (const factor of CRUST_OVERSAMPLE_FACTORS) {
            const label = factor === 1 ? 'Off' : `${factor}×`;
            expect(group.getByRole('button', { name: label })).toBeInTheDocument();
        }
    });

    it('dispatches the 2x numeric choice through the private gesture adapter', () => {
        const start = vi.fn(() => 1);
        const change = vi.fn(() => Promise.resolve());
        const create = vi.spyOn(gestureUseCase, 'createCrustParameterGesture').mockReturnValueOnce({
            start,
            change,
            isCurrent: () => true,
            settle: () => Promise.resolve(),
            cancel: () => undefined,
            dispose: () => undefined,
        });
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: '2×' }));

        expect(create).toHaveBeenCalledWith('crust-1');
        expect(start).toHaveBeenCalledExactlyOnceWith('oversampling');
        expect(change).toHaveBeenCalledExactlyOnceWith('oversampling', 2, false, true);
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('claims no contentinfo landmark for its control strip', () => {
        render(<CrustPanel deviceId="crust-1" />);

        // A device panel is not page footer content: a <footer> with only <div>
        // ancestors maps to `contentinfo` and collides with the app status bar,
        // which must be the page's unique landmark.
        expect(screen.queryByRole('contentinfo')).toBeNull();
        expect(screen.getByRole('button', { name: 'Reset peak' })).toBeInTheDocument();
    });

    it('offers a keyboard-focusable Crust controls scroll region', () => {
        render(<CrustPanel deviceId={'crust-1'} />);
        expect(screen.getByRole('region', { name: 'Crust controls' })).toHaveAttribute('tabindex', '0');
    });

    it('uses opaque semantic foregrounds for the fader labels', () => {
        render(<CrustPanel deviceId="crust-1" />);

        for (const name of ['Push', 'Ceiling']) {
            const label = screen.getByText(name);
            expect(label).toHaveClass('text-muted-foreground');
            expect(label.className).not.toMatch(/text-muted-foreground\//u);
        }
    });

    it('keeps control zone scroll container from collapsing sections with [&>*]:shrink-0', () => {
        render(<CrustPanel deviceId="crust-1" />);
        const scrollContainer = wall().closest('.overflow-y-auto');
        expect(scrollContainer).not.toBeNull();
        expect(scrollContainer).toHaveClass('[&>*]:shrink-0');
    });
});

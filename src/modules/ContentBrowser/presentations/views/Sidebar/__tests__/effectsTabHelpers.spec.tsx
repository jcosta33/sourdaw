import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { EffectItem, UnimplementedBadge, SoonBadge } from '../effectsTabHelpers';

import type { PluginDescriptorView as PluginDescriptor } from '../../../../models/PluginDescriptorViewTypes';
import type { SidebarPanelActions } from '../SidebarTypes';

const mocks = vi.hoisted(() => ({
    executeAddDeviceAction: vi.fn(),
    executeAppAction: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    executeAddDeviceAction: mocks.executeAddDeviceAction,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeAppAction: mocks.executeAppAction,
    executeUserAppAction: vi.fn(),
}));

const createPanelActions = (): SidebarPanelActions => ({
    showBacteria: vi.fn(),
    showCrumbs: vi.fn(),
    showCrust: vi.fn(),
    showDevice: vi.fn(),
    showDutchOven: vi.fn(),
    showFermenter: vi.fn(),
    showGluten: vi.fn(),
    showGrandBoule: vi.fn(),
    showLevain: vi.fn(),
    showProof: vi.fn(),
    showScoring: vi.fn(),
    showToaster: vi.fn(),
    showYeast: vi.fn(),
    revealDevice: vi.fn(),
});

const createPlugin = (overrides?: Partial<PluginDescriptor>): PluginDescriptor => ({
    id: 'builtin-reverb',
    name: 'Reverb',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'effect',
    parameters: [],
    hasCustomUI: false,
    ...overrides,
});

// This environment presses no button for a key, so this does what a browser does with the key events: Enter presses
// on keydown and Space at its release, unless the default was prevented. A Space whose keydown was prevented presses
// nothing at its release either.
const pressKey = (button: HTMLElement, key: 'Enter' | ' '): void => {
    const isPressUnclaimed = fireEvent.keyDown(button, { key });
    if (isPressUnclaimed && key === 'Enter') {
        fireEvent.click(button);
    }
    const isReleaseUnclaimed = fireEvent.keyUp(button, { key });
    if (isPressUnclaimed && isReleaseUnclaimed && key === ' ') {
        fireEvent.click(button);
    }
};

describe('effectsTabHelpers components', () => {
    beforeEach(() => {
        mocks.executeAddDeviceAction.mockReset();
        mocks.executeAppAction.mockReset();
        mocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-1' });
        mocks.executeAppAction.mockResolvedValue(undefined);
    });

    describe('EffectItem', () => {
        it('should render correctly', () => {
            const mockPlugin = createPlugin({
                name: 'Test Effect',
                parameters: [{}, {}] as unknown as PluginDescriptor['parameters'],
            });
            render(<EffectItem plugin={mockPlugin} selectedTrackId="t1" />);
            expect(screen.getByText('Test Effect')).toBeInTheDocument();
            expect(screen.getByRole('button')).toHaveAccessibleDescription(
                'Effect · 2 params. Add "Test Effect" to selected track'
            );
        });

        it('draws its name in the name tone at rest and in the primary tone under the pointer', () => {
            render(<EffectItem plugin={createPlugin({ name: 'Test Effect' })} selectedTrackId="t1" />);
            const name = screen.getByText('Test Effect');

            expect(screen.getByRole('button')).toHaveClass('group/browser-row');
            expect(name).toHaveClass('text-text-name', 'group-hover/browser-row:text-text-primary');
            expect(name).not.toHaveClass('text-foreground');
        });

        // The application compiler carries the catalog id, the key a device is
        // stored under; catalog names are unique but the id stays the rule.
        it('adds the clicked effect by id', () => {
            const mockPlugin = createPlugin({ id: 'faust-de-esser', name: 'Wideband De-esser' });

            render(<EffectItem plugin={mockPlugin} selectedTrackId="t1" />);
            fireEvent.click(screen.getByRole('button'));

            expect(mocks.executeAddDeviceAction).toHaveBeenCalledWith('t1', 'faust-de-esser');
        });

        it('adds the keyboard-activated effect by id as well', () => {
            const mockPlugin = createPlugin({ id: 'builtin-stereo-widener', name: 'Stereo Widener' });

            render(<EffectItem plugin={mockPlugin} selectedTrackId="t1" />);
            pressKey(screen.getByRole('button'), 'Enter');

            expect(mocks.executeAddDeviceAction).toHaveBeenCalledWith('t1', 'builtin-stereo-widener');
        });

        it('reveals the device a click added, once, after the add commits', async () => {
            mocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-9' });
            const panelActions = createPanelActions();

            render(<EffectItem plugin={createPlugin({ id: 'eq' })} selectedTrackId="t1" panelActions={panelActions} />);
            fireEvent.click(screen.getByRole('button'));

            expect(mocks.executeAddDeviceAction).toHaveBeenCalledOnce();
            await waitFor(() => expect(panelActions.revealDevice).toHaveBeenCalledExactlyOnceWith('device-9'));
        });

        it('reveals the device a keyboard activation added', async () => {
            mocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-9' });
            const panelActions = createPanelActions();

            render(<EffectItem plugin={createPlugin({ id: 'eq' })} selectedTrackId="t1" panelActions={panelActions} />);
            pressKey(screen.getByRole('button'), ' ');

            await waitFor(() => expect(panelActions.revealDevice).toHaveBeenCalledExactlyOnceWith('device-9'));
        });

        it('reveals a committed-degraded add, whose device is in project truth', async () => {
            mocks.executeAddDeviceAction.mockResolvedValue({ status: 'committed-degraded', deviceId: 'device-9' });
            const panelActions = createPanelActions();

            render(<EffectItem plugin={createPlugin({ id: 'eq' })} selectedTrackId="t1" panelActions={panelActions} />);
            fireEvent.click(screen.getByRole('button'));

            await waitFor(() => expect(panelActions.revealDevice).toHaveBeenCalledExactlyOnceWith('device-9'));
        });

        it('reveals nothing when the add was refused', async () => {
            mocks.executeAddDeviceAction.mockResolvedValue({ status: 'not-applied', deviceId: null });
            const panelActions = createPanelActions();

            render(<EffectItem plugin={createPlugin({ id: 'eq' })} selectedTrackId="t1" panelActions={panelActions} />);
            fireEvent.click(screen.getByRole('button'));

            expect(mocks.executeAddDeviceAction).toHaveBeenCalledOnce();
            // The component attached its reveal continuation to this promise
            // first, so it has run by the time this await resumes.
            await mocks.executeAddDeviceAction.mock.results[0]?.value;
            expect(panelActions.revealDevice).not.toHaveBeenCalled();
        });

        it('adds and reveals nothing without a selected track', () => {
            const panelActions = createPanelActions();

            render(
                <EffectItem plugin={createPlugin({ id: 'eq' })} selectedTrackId={null} panelActions={panelActions} />
            );
            fireEvent.click(screen.getByRole('button'));
            pressKey(screen.getByRole('button'), 'Enter');

            expect(mocks.executeAddDeviceAction).not.toHaveBeenCalled();
            expect(panelActions.revealDevice).not.toHaveBeenCalled();
        });
    });

    describe('UnimplementedBadge', () => {
        it('should render correctly', () => {
            render(<UnimplementedBadge />);
            expect(screen.getByText('Soon')).toBeInTheDocument();
        });
    });

    describe('SoonBadge', () => {
        it('should render correctly', () => {
            render(<SoonBadge />);
            expect(screen.getByText('soon')).toBeInTheDocument();
        });
    });
});

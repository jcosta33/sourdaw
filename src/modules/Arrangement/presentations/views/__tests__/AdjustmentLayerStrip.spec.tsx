import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
    SIGNAL_SECTION_INK_CLASS,
    SIGNAL_SECTION_TINT_CLASS,
    SIGNAL_SHEER_BASE_CLASS,
    signalColorStyle,
} from '#/components/daw/signalTintStyle';
import { LONG_PRESS_MS } from '#/components/daw/useLongPress';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { adjustmentLayerStore, EFFECT_PRESETS, type AdjustmentEffectType } from '../../../stores/adjustmentLayer';
import {
    AdjustmentLayerStrip,
    EMPTY_RANGE_SENTINEL,
    DEFAULT_FULL_RANGE_REGION,
    getAdjustmentLayerStripHeight,
} from '../AdjustmentLayerStrip';

type MockLayer = {
    id: string;
    name: string;
    effectType: AdjustmentEffectType;
    parameters: Array<{ name: string; value: number; min: number; max: number; unit: string }>;
    affectedTrackIds: string[];
    insertionIndex: number;
    regions: Array<{
        id: string;
        startBeat: number;
        endBeat: number;
        blend: number;
        fadeInBeats: number;
        fadeOutBeats: number;
    }>;
    enabled: boolean;
    mix: number;
    color: string;
};

const mocks = vi.hoisted(() => ({
    layers: [] as MockLayer[],
    tracks: [] as Array<{ id: string; name: string }>,
    executeUserAppAction: vi.fn(),
    captureGestureBeat: vi.fn(() => 0),
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    captureGestureBeat: mocks.captureGestureBeat,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: (_store: unknown, defaultValue: unknown) => {
        // The component subscribes to adjustmentLayerStore then trackStore.
        // Distinguish by the default value's shape: adjustment state carries a
        // `layers` key; track state carries a `tracks` key.
        const def = defaultValue as Record<string, unknown>;
        if ('layers' in def) {
            return { layers: mocks.layers };
        }
        return { tracks: mocks.tracks };
    },
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('../TimelineChromeSurface', () => ({
    TimelineChromeSurface: ({
        children,
        role,
        'aria-label': ariaLabel,
        style,
        ref,
        className,
        'data-onboarding': onboardingAnchor,
    }: {
        children: React.ReactNode;
        role?: string;
        'aria-label'?: string;
        style?: React.CSSProperties;
        ref?: React.Ref<HTMLDivElement>;
        className?: string;
        'data-onboarding'?: string;
    }) => (
        <div
            ref={ref}
            className={className}
            role={role}
            aria-label={ariaLabel}
            style={style}
            data-testid="timeline-chrome"
            data-onboarding={onboardingAnchor}
        >
            {children}
        </div>
    ),
}));

describe('AdjustmentLayerStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.layers = [];
    });

    // The drag cases stub `window.addEventListener`; without restoring it the
    // stub outlives them and swallows every later window listener.
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const renderStrip = () => {
        // A released drag asks the store itself whether its region is still there.
        adjustmentLayerStore.set({ layers: mocks.layers });
        return render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={0} />);
    };

    // The strip stands only once there is a layer; the track list's "+" menu makes the first.
    const oneLayer = (): MockLayer[] => [{ ...layerWithRegion(), regions: [] }];

    it('should render without crashing', () => {
        mocks.layers = oneLayer();
        const { container } = renderStrip();
        expect(container.firstChild).not.toBeNull();
    });

    it('renders no strip region while there are no layers', () => {
        renderStrip();
        expect(screen.queryByRole('region', { name: /adjustment layers/i })).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent('');
    });

    it('should expose a region role with an accessible name', () => {
        mocks.layers = oneLayer();
        renderStrip();
        const region = screen.getByRole('region', { name: /adjustment layers/i });
        expect(region).toBeInTheDocument();
    });

    it('marks the strip for the tour', () => {
        mocks.layers = oneLayer();
        renderStrip();
        expect(screen.getByRole('region', { name: /adjustment layers/i })).toHaveAttribute(
            'data-onboarding',
            'layer-strip'
        );
    });

    it('should render a bar per layer', () => {
        mocks.layers = [
            {
                id: 'L1',
                name: 'EQ Layer',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 0,
                regions: [{ id: 'r1', startBeat: 0, endBeat: 4, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                enabled: true,
                mix: 1,
                color: '#ff0000',
            },
            {
                id: 'L2',
                name: 'Compressor',
                effectType: 'volume',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 1,
                regions: [{ id: 'r2', startBeat: 2, endBeat: 8, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                enabled: true,
                mix: 1,
                color: '#00ff00',
            },
        ];
        renderStrip();
        expect(screen.getByText('EQ Layer')).toBeInTheDocument();
        expect(screen.getByText('Compressor')).toBeInTheDocument();
    });

    it('should dispatch addAdjustmentRegion on Alt+click of a lane', () => {
        mocks.layers = [
            {
                id: 'L1',
                name: 'EQ Layer',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 0,
                regions: [],
                enabled: true,
                mix: 1,
                color: '#ff0000',
            },
        ];
        renderStrip();
        const layerRow = screen.getByRole('row', { name: 'EQ Layer adjustment layer' });
        fireEvent.click(layerRow, { altKey: true, button: 0, clientX: 200 });
        const calls = mocks.executeUserAppAction.mock.calls;
        const addRegionCall = calls.find((call) => {
            const action = call[0] as { type: string };
            return action.type === 'addAdjustmentRegion';
        });
        expect(addRegionCall).toBeDefined();
    });

    it.each([
        { enabled: true, label: 'Disable Layer' },
        { enabled: false, label: 'Enable Layer' },
    ])('should open a context menu on right-click of a region, offering $label', ({ enabled, label }) => {
        mocks.layers = [
            {
                id: 'L1',
                name: 'EQ Layer',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 0,
                regions: [{ id: 'r1', startBeat: 2, endBeat: 8, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                enabled,
                mix: 1,
                color: '#ff0000',
            },
        ];
        renderStrip();

        fireEvent.contextMenu(screen.getByRole('button', { name: /^Adjustment region/ }), { clientX: 100 });

        const menu = within(screen.getByTestId('adjustment-layer-context-menu'));
        expect(menu.getByText('Remove Region')).toBeInTheDocument();
        expect(menu.getByRole('button', { name: label })).toBeInTheDocument();
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618): without a menu-role ancestor a Delete
    // from inside the open menu deletes the arrangement clips behind it.
    it('layer context menu items sit inside a [role="menu"] surface', () => {
        mocks.layers = [
            {
                id: 'L1',
                name: 'EQ Layer',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 0,
                regions: [],
                enabled: true,
                mix: 1,
                color: '#ff0000',
            },
        ];
        renderStrip();
        const layerRow = screen.getByRole('row', { name: 'EQ Layer adjustment layer' });
        fireEvent.contextMenu(layerRow, { clientX: 100, clientY: 100 });

        expect(
            within(screen.getByTestId('adjustment-layer-context-menu'))
                .getByText(/disable layer|enable layer/i)
                .closest('[role="menu"]')
        ).not.toBeNull();
    });

    it('has no title row: no heading text and no add button of its own', () => {
        mocks.layers = oneLayer();
        renderStrip();

        expect(screen.queryByText('Adjustment Layers')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /add adjustment layer/i })).not.toBeInTheDocument();
    });

    it.each([
        { layers: 0, height: 0 },
        { layers: 1, height: 20 },
        { layers: 3, height: 60 },
    ])('is $height px high with $layers layers', ({ layers, height }) => {
        expect(getAdjustmentLayerStripHeight(layers)).toBe(height);
    });

    const layerWithRegion = (): MockLayer => ({
        id: 'L1',
        name: 'EQ Layer',
        effectType: 'eq',
        parameters: [{ name: 'Low Gain', value: 3, min: -12, max: 12, unit: 'dB' }],
        affectedTrackIds: ['t1'],
        insertionIndex: 0,
        regions: [{ id: 'r1', startBeat: 2, endBeat: 8, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
        enabled: true,
        mix: 0.7,
        color: '#ff0000',
    });

    const findCall = (type: string): unknown => {
        const call = mocks.executeUserAppAction.mock.calls.find((c) => (c[0] as { type: string }).type === type);
        if (!call) {
            throw new Error(`expected executeUserAppAction call of type ${type}`);
        }
        return call[0];
    };

    it('toggles a layer enabled from the row power button', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Disable layer' }));
        expect(findCall('toggleAdjustmentLayer')).toMatchObject({
            type: 'toggleAdjustmentLayer',
            payload: { layerId: 'L1' },
        });
    });

    it('marks a disabled layer with a different power icon, not colour alone', () => {
        mocks.layers = [{ ...layerWithRegion(), enabled: false }];
        renderStrip();

        const button = screen.getByRole('button', { name: 'Enable layer' });
        expect(button.querySelector('svg')).toHaveClass('lucide-power-off');
    });

    it('keeps the plain power icon on an enabled layer', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();

        const icon = screen.getByRole('button', { name: 'Disable layer' }).querySelector('svg');
        expect(icon).toHaveClass('lucide-power');
        expect(icon).not.toHaveClass('lucide-power-off');
    });

    const regionFrom = (startBeat: number, endBeat: number, id = 'r1') => ({
        id,
        startBeat,
        endBeat,
        blend: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
    });

    const layerSpanning = (...regions: MockLayer['regions']): MockLayer => ({ ...layerWithRegion(), regions });

    const bandCells = () =>
        screen
            .queryAllByRole('button', { name: /^Adjustment region/ })
            .map((button) => button.closest('[role="gridcell"]'));

    describe('band geometry', () => {
        it.each([
            { pixelsPerBeat: 20, scrollX: 0, left: '0px', width: '80px' },
            { pixelsPerBeat: 50, scrollX: 0, left: '0px', width: '200px' },
            { pixelsPerBeat: 50, scrollX: 30, left: '-30px', width: '200px' },
        ])(
            'draws a band from beat 0 at the ruler origin ($pixelsPerBeat px/beat, scrolled $scrollX)',
            ({ pixelsPerBeat, scrollX, left, width }) => {
                mocks.layers = [layerSpanning(regionFrom(0, 4))];
                render(<AdjustmentLayerStrip pixelsPerBeat={pixelsPerBeat} scrollX={scrollX} />);

                expect(bandCells()[0]).toHaveStyle({ left, width });
            }
        );

        it('keeps the right edge of a band half scrolled out', () => {
            // Beats 2 to 8 are 40px to 160px; scrolled 100 the right edge stands at 60px.
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={100} />);

            expect(bandCells()[0]).toHaveStyle({ left: '-60px', width: '120px' });
        });

        it('culls only a band that is fully out of the strip on either side', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 20));
            // At 20px a beat, scrolled 100: ends at 0px, ends at 1px, starts at 499px, starts at 500px.
            mocks.layers = [
                layerSpanning(
                    regionFrom(0, 5, 'gone-left'),
                    regionFrom(1, 5.05, 'sliver-left'),
                    regionFrom(29.95, 34, 'sliver-right'),
                    regionFrom(30, 34, 'gone-right')
                ),
            ];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={100} />);

            expect(
                screen
                    .getAllByRole('button', { name: /^Adjustment region/ })
                    .map((button) => button.getAttribute('aria-label'))
            ).toEqual(['Adjustment region, beats 1.00 to 5.05', 'Adjustment region, beats 29.95 to 34.00']);
        });

        it('keeps a focused band mounted while it is scrolled out, until focus leaves it', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            const view = render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={0} />);
            act(() => screen.getByRole('button', { name: /^Adjustment region/ }).focus());

            view.rerender(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={10000} />);
            const band = screen.getByRole('button', { name: /^Adjustment region/ });
            expect(band).toHaveFocus();

            act(() => band.blur());
            expect(screen.queryByRole('button', { name: /^Adjustment region/ })).not.toBeInTheDocument();
        });

        it('keeps a focused edge mounted while it is scrolled out', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            const view = render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={0} />);
            act(() => screen.getByRole('separator', { name: 'Region end' }).focus());

            view.rerender(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={10000} />);

            expect(screen.getByRole('separator', { name: 'Region end' })).toHaveFocus();
        });

        it('clips the row and the strip without making either a scroll container', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            renderStrip();

            expect(screen.getByRole('row')).toHaveClass('overflow-clip');
            expect(screen.getByRole('region', { name: 'Adjustment layers' })).toHaveClass('overflow-clip');
        });
    });

    describe('grips', () => {
        const grips = () => [
            screen.getByRole('separator', { name: 'Region start' }),
            screen.getByRole('separator', { name: 'Region end' }),
            screen.getByRole('slider', { name: 'Fade in' }),
            screen.getByRole('slider', { name: 'Fade out' }),
        ];

        it('are unseen at rest but keep their size and cursor, and show on hover, focus and without hover', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(grips()[0]!.closest('[data-region-id]')).toHaveClass('group/region');
            for (const grip of grips()) {
                expect(grip).toHaveClass(
                    'opacity-0',
                    'group-hover/region:opacity-100',
                    'group-focus-within/region:opacity-100',
                    '[@media(hover:none)]:opacity-100'
                );
                expect(grip).not.toHaveClass('opacity-100');
            }
            const [start, , fadeIn] = grips();
            expect(start).toHaveClass('w-1', 'cursor-ew-resize', 'focus-visible:ring-1');
            expect(fadeIn).toHaveStyle({ width: '8px', height: '8px' });
            expect(fadeIn).toHaveClass('cursor-col-resize');
        });

        it.each(['Region start', 'Region end', 'Fade in', 'Fade out'])(
            'stay shown while %s is dragged, also with the pointer outside the region, until the release',
            (name) => {
                mocks.layers = [layerWithRegion()];
                renderStrip();
                const role = name.startsWith('Fade') ? 'slider' : 'separator';

                fireEvent.mouseDown(screen.getByRole(role, { name }), { button: 0, clientX: 40 });
                fireEvent.mouseMove(window, { clientX: 400 });
                fireEvent.mouseLeave(screen.getByRole(role, { name }).closest('[data-region-id]')!);

                for (const grip of grips()) {
                    expect(grip).toHaveClass('opacity-100');
                }
                fireEvent.mouseUp(window);
                for (const grip of grips()) {
                    expect(grip).not.toHaveClass('opacity-100');
                }
            }
        );

        it('leave the name clear of the left one and cut it short of the right one', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();
            const name = screen.getByText(layerWithRegion().name);
            const inset = Number(/(?:^|\s)px-(\d+)/.exec(name.className)?.[1]) * 4;

            // The name spans its band, 40px to 160px, and stands in from both ends by the widest grip.
            expect(name).toHaveStyle({ left: '40px', width: '120px' });
            expect(name).toHaveClass('truncate');
            for (const fade of [grips()[2]!, grips()[3]!]) {
                expect(inset).toBeGreaterThanOrEqual(Number.parseFloat(fade.style.width));
            }
        });
    });

    describe('layer name', () => {
        const name = () => screen.getByText('EQ Layer');

        it('stands in the first band in view, not one scrolled out before it', () => {
            // Scrolled 100: the first band ends at -60px, the second stands at 100px to 180px.
            mocks.layers = [layerSpanning(regionFrom(10, 14, 'r2'), regionFrom(0, 2))];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={100} />);

            expect(name()).toHaveStyle({ left: '100px', width: '80px' });
            expect(name()).toHaveClass('pointer-events-none', 'truncate', 'text-[11px]');
            expect(screen.getAllByText('EQ Layer')).toHaveLength(1);
        });

        it('stays inside the part of its band that is in view', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 20));
            mocks.layers = [layerSpanning(regionFrom(0, 40))];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={100} />);

            expect(name()).toHaveStyle({ left: '0px', width: '500px' });
        });

        it('is written in a section name’s ink and weight on a band', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            renderStrip();

            expect(name()).toHaveClass(SIGNAL_SECTION_INK_CLASS, 'font-medium', 'px-2', 'truncate');
        });

        it('stands quietly at the row’s left end with no band in view', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={10000} />);

            expect(name()).toHaveClass('left-0', 'text-text-tertiary', 'pointer-events-none');
            expect(bandCells()).toHaveLength(0);
        });

        it('stands in the full-range band of a layer with no regions', () => {
            mocks.layers = oneLayer();
            renderStrip();

            expect(name()).toHaveStyle({ left: '0px', width: '4000px' });
        });

        it('passes over a sliver with no room for a letter to the next band in view', () => {
            // Scrolled 70: the first band shows 10px, the second stands at 130px to 210px.
            mocks.layers = [layerSpanning(regionFrom(0, 4), regionFrom(10, 14, 'r2'))];
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={70} />);

            expect(name()).toHaveStyle({ left: '130px', width: '80px' });
        });

        it('takes a band with 24px for text inside its padding, and no less', () => {
            mocks.layers = [layerSpanning(regionFrom(0, 4))];
            const { rerender } = render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={40} />);
            expect(name()).toHaveStyle({ left: '0px', width: '40px' });

            rerender(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={41} />);
            expect(name()).toHaveClass('left-0', 'text-text-tertiary');
        });
    });

    describe('the band of a layer with no regions', () => {
        const fullBand = () => {
            const band = screen.getByRole('row').querySelector('[data-full-range]');
            if (!(band instanceof HTMLElement)) {
                throw new TypeError('Missing full-range band');
            }
            return band;
        };

        beforeEach(() => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 20));
            mocks.layers = oneLayer();
        });

        it.each([
            { reach: 'scrolled to 0', pixelsPerBeat: 20, scrollX: 0, left: '0px', width: '500px' },
            { reach: 'scrolled past beat 200', pixelsPerBeat: 20, scrollX: 5000, left: '-5000px', width: '5500px' },
            {
                reach: 'at a zoom where 200 beats end inside',
                pixelsPerBeat: 2,
                scrollX: 0,
                left: '0px',
                width: '500px',
            },
        ])('runs from beat 0 to the lane’s right end, $reach', ({ pixelsPerBeat, scrollX, left, width }) => {
            render(<AdjustmentLayerStrip pixelsPerBeat={pixelsPerBeat} scrollX={scrollX} />);

            expect(fullBand()).toHaveStyle({ left, width });
            expect(screen.getByText('EQ Layer')).toHaveStyle({ left: '0px', width: '500px' });
        });

        it('is a square section box on an opaque ground, at half strength', () => {
            renderStrip();

            expect(fullBand()).toHaveClass(SIGNAL_SECTION_TINT_CLASS);
            expect(fullBand()).not.toHaveClass(SIGNAL_SHEER_BASE_CLASS);
            expect(fullBand().className).not.toMatch(/\brounded/u);
            expect(fullBand()).toHaveStyle({ opacity: '0.5' });
        });
    });

    describe('the full layer name on hover', () => {
        const hoverTargets = () => screen.getAllByTitle('EQ Layer');

        it('covers the lane without being read out, and a press on it is a press on the lane', () => {
            mocks.layers = oneLayer();
            renderStrip();
            const [lane] = hoverTargets();
            if (!lane) {
                throw new Error('Missing lane hover target');
            }

            expect(lane).toHaveAttribute('aria-hidden', 'true');
            expect(lane).toHaveClass('absolute', 'inset-0');
            // A target that took no pointer would show no name, and one drawn after the bands would cover them.
            expect(lane).not.toHaveClass('pointer-events-none');
            expect(screen.getByRole('row').firstElementChild).toBe(lane);
            expect(screen.getByRole('row')).not.toHaveAttribute('title');

            fireEvent.click(lane, { altKey: true, button: 0, clientX: 200 });
            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'L1', startBeat: 10, endBeat: 14, blend: 1 },
            });
        });

        it('covers a region band from inside its button, so that a press on it is a press on the band', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();
            const button = screen.getByRole('button', { name: /^Adjustment region/ });
            const band = within(button).getByTitle('EQ Layer');

            expect(band).toHaveAttribute('aria-hidden', 'true');
            expect(button).not.toHaveAttribute('title');

            fireEvent.contextMenu(band, { clientX: 60, clientY: 10 });
            expect(
                within(screen.getByTestId('adjustment-layer-context-menu')).getByText('Remove Region')
            ).toBeVisible();
        });

        it('gives the row’s controls no second tip', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            for (const label of ['Disable layer', 'Affected tracks', 'Remove layer']) {
                expect(screen.getByRole('button', { name: label }).closest('[title]')).toBeNull();
            }
        });
    });

    describe('row controls', () => {
        const control = (label: string) => screen.getByRole('button', { name: label });

        it('hides them without taking a press until hover or keyboard focus', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            for (const label of ['Disable layer', 'Affected tracks', 'Remove layer']) {
                expect(control(label)).toHaveClass(
                    'opacity-0',
                    'pointer-events-none',
                    'group-hover/layer:opacity-100',
                    'group-hover/layer:pointer-events-auto',
                    'group-focus-visible/layer:opacity-100',
                    'group-has-[[data-layer-controls]_:focus-visible]/layer:opacity-100'
                );
                expect(control(label)).not.toHaveAttribute('tabindex', '-1');
            }
            expect(control('Remove layer').closest('[role="gridcell"]')).toHaveClass('pointer-events-none', 'right-0');
        });

        it('lays the keys’ grounds square and touching, with each focus ring inside its own key', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            const cell = control('Remove layer').closest('[role="gridcell"]');
            expect(cell).toHaveClass('flex', 'top-px', 'right-0');
            expect(cell?.className).not.toMatch(/\bgap-|\brounded/u);
            expect(cell?.childElementCount).toBe(3);
            for (const label of ['Disable layer', 'Affected tracks', 'Remove layer']) {
                expect(control(label)).toHaveClass(
                    'h-[18px]',
                    'w-6',
                    'bg-timeline-chord-chip',
                    'focus-visible:ring-inset'
                );
                expect(control(label).className).not.toMatch(/\brounded/u);
            }
        });

        it('always shows the off sign of a layer that is off, and only that one', () => {
            mocks.layers = [{ ...layerWithRegion(), enabled: false }];
            renderStrip();

            expect(control('Enable layer')).not.toHaveClass('opacity-0');
            expect(control('Affected tracks')).toHaveClass('opacity-0', 'pointer-events-none');
            expect(control('Remove layer')).toHaveClass('opacity-0', 'pointer-events-none');
        });
    });

    describe('layer keys and the regions under them', () => {
        const KEYS = ['Disable layer', 'Affected tracks', 'Remove layer'];
        const key = (label: string) => screen.getByRole('button', { name: label });
        const HOVER_REVEAL = ['group-hover/layer:opacity-100', 'group-hover/layer:pointer-events-auto'];
        const ROW_FOCUS_REVEAL = [
            'group-focus-visible/layer:opacity-100',
            'group-focus-visible/layer:pointer-events-auto',
        ];
        const KEY_FOCUS_REVEAL = [
            'group-has-[[data-layer-controls]_:focus-visible]/layer:opacity-100',
            'group-has-[[data-layer-controls]_:focus-visible]/layer:pointer-events-auto',
        ];

        // A lane 500px wide at 20px a beat: the keys' space starts at 428px, past beat 21.4.
        beforeEach(() => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 20));
        });

        const EVERY_REVEAL = [...HOVER_REVEAL, ...ROW_FOCUS_REVEAL, ...KEY_FOCUS_REVEAL];
        const expectAFocusedKeyToRevealAlone = (label: string) => {
            expect(key(label)).toHaveClass('pointer-events-none', ...KEY_FOCUS_REVEAL);
            for (const reveal of [...HOVER_REVEAL, ...ROW_FOCUS_REVEAL]) {
                expect(key(label)).not.toHaveClass(reveal);
            }
        };

        it.each([
            { where: 'ending short of the keys’ space', regions: [regionFrom(2, 21)] },
            { where: 'starting past the lane’s right end', regions: [regionFrom(26, 30)] },
            { where: 'none, so the whole-song band', regions: [] },
        ])('are revealed by hover with a region $where', ({ regions }) => {
            mocks.layers = [layerSpanning(...regions)];
            renderStrip();

            for (const label of KEYS) {
                expect(key(label)).toHaveClass(...EVERY_REVEAL);
            }
        });

        it.each([
            { where: 'reaching into the keys’ space', regions: [regionFrom(2, 22)] },
            { where: 'running past the lane’s right end', regions: [regionFrom(2, 40)] },
            { where: 'inside the keys’ space', regions: [regionFrom(2, 4), regionFrom(22, 24, 'r2')] },
        ])('show only to a focused key with a region $where, not to a hovered or focused row', ({ regions }) => {
            mocks.layers = [layerSpanning(...regions)];
            renderStrip();

            for (const label of KEYS) {
                expectAFocusedKeyToRevealAlone(label);
                expect(key(label)).toHaveClass('opacity-0');
                expect(key(label)).not.toHaveAttribute('tabindex', '-1');
            }
        });

        it('give way to a region that a live drag brings under them, and return when it leaves', () => {
            mocks.layers = [layerSpanning(regionFrom(2, 8))];
            renderStrip();

            fireEvent.mouseDown(screen.getByRole('separator', { name: 'Region end' }), { button: 0, clientX: 160 });
            fireEvent.mouseMove(window, { clientX: 460 });
            for (const label of KEYS) {
                expectAFocusedKeyToRevealAlone(label);
            }

            fireEvent.mouseMove(window, { clientX: 200 });
            for (const label of KEYS) {
                expect(key(label)).toHaveClass(...EVERY_REVEAL);
            }
            fireEvent.mouseUp(window);
        });

        it('are not shown merely because the device has no hover', () => {
            mocks.layers = oneLayer();
            renderStrip();

            for (const label of KEYS) {
                expect(key(label).className).not.toContain('hover:none');
            }
        });

        it.each([
            { space: 'free', end: 8 },
            { space: 'covered', end: 24 },
        ])('show the off sign of a layer that is off, taking no press at rest, with the space $space', ({ end }) => {
            mocks.layers = [{ ...layerSpanning(regionFrom(2, end)), enabled: false }];
            renderStrip();

            expect(key('Enable layer')).not.toHaveClass('opacity-0');
            expect(key('Enable layer')).toHaveClass('pointer-events-none', ...KEY_FOCUS_REVEAL);
        });
    });

    describe('the menu key on a region that starts left of the view', () => {
        const ROW_LEFT = 100;

        it.each([
            { chord: 'Shift+F10', init: { key: 'F10', shiftKey: true } },
            { chord: 'ContextMenu', init: { key: 'ContextMenu' } },
        ])('opens the menu by $chord no further left than the row', ({ init }) => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
                if (this.getAttribute('aria-label')?.startsWith('Adjustment region')) {
                    return new DOMRect(-600, 0, 900, 18);
                }
                return new DOMRect(ROW_LEFT, 0, 500, 20);
            });
            mocks.layers = [layerWithRegion()];
            renderStrip();

            fireEvent.keyDown(screen.getByRole('button', { name: /^Adjustment region/ }), init);

            expect(screen.getByTestId('adjustment-layer-context-menu').style.left).toBe(`${ROW_LEFT}px`);
        });
    });

    describe('the region menu’s layer actions', () => {
        const menu = () => within(screen.getByTestId('adjustment-layer-context-menu'));
        const openRegionMenu = (enabled = true) => {
            mocks.layers = [{ ...layerWithRegion(), enabled }];
            renderStrip();
            fireEvent.contextMenu(findRegionElement(), { clientX: 60, clientY: 10 });
        };

        it('follow the region’s own items', () => {
            openRegionMenu();
            const surface = screen.getByTestId('adjustment-layer-context-menu');
            const items = Array.from(surface.querySelectorAll('button'), (item) => item.textContent);

            expect(items).toEqual([
                'Edit Layer Parameters…',
                'Remove Region',
                'Disable Layer',
                'Affected Tracks…',
                'Remove Layer',
            ]);
        });

        it.each([
            { enabled: true, label: 'Disable Layer' },
            { enabled: false, label: 'Enable Layer' },
        ])('switch the layer with $label and close the menu', ({ enabled, label }) => {
            openRegionMenu(enabled);

            fireEvent.click(menu().getByText(label));

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'toggleAdjustmentLayer',
                payload: { layerId: 'L1' },
            });
            expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
        });

        it('open the affected tracks of the layer', () => {
            openRegionMenu();

            fireEvent.click(menu().getByText('Affected Tracks…'));

            expect(screen.getByRole('dialog', { name: 'Affected Tracks for EQ Layer' })).toBeInTheDocument();
        });

        it('remove the layer', () => {
            openRegionMenu();

            fireEvent.click(menu().getByText('Remove Layer'));

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'removeAdjustmentLayer',
                payload: { layerId: 'L1' },
            });
        });
    });

    describe('the menu key on a layer key', () => {
        it.each(
            ['Disable layer', 'Affected tracks', 'Remove layer'].flatMap((label) => [
                { label, chord: 'Shift+F10', init: { key: 'F10', shiftKey: true } },
                { label, chord: 'ContextMenu', init: { key: 'ContextMenu' } },
            ])
        )('adds at the playhead from $label by $chord', ({ label, init }) => {
            mocks.layers = [layerWithRegion()];
            renderStrip();
            const layerKey = screen.getByRole('button', { name: label });
            layerKey.focus();

            // A browser follows a menu key that nothing claimed with a context menu at no pointer position.
            if (fireEvent.keyDown(layerKey, init)) {
                fireEvent.contextMenu(layerKey, { clientX: 0, clientY: 0 });
            }

            const menu = within(screen.getByTestId('adjustment-layer-context-menu'));
            expect(menu.getByText('Add Region at Playhead')).toBeInTheDocument();
            expect(menu.queryByText('Add Region Here')).not.toBeInTheDocument();
        });
    });

    describe('focus rings and forced-colour edges', () => {
        const FORCED_EDGE = [
            'forced-colors:outline-1',
            'forced-colors:outline-solid',
            'forced-colors:outline-[CanvasText]',
            'forced-colors:-outline-offset-1',
        ];

        beforeEach(() => {
            mocks.layers = [layerWithRegion()];
        });

        it('draw the row’s ring at full strength, with an inward outline for forced colours', () => {
            renderStrip();
            const row = screen.getByRole('row');

            expect(row).toHaveClass(
                'after:ring-ring',
                'after:ring-inset',
                'focus-visible:after:ring-1',
                'focus-visible:outline-hidden',
                'focus-visible:-outline-offset-2'
            );
            expect(row).not.toHaveClass('outline-none');
        });

        it.each(['Region start', 'Region end'])('draw the ring of %s inside, with an outline', (name) => {
            renderStrip();
            const edge = screen.getByRole('separator', { name });

            expect(edge).toHaveClass(
                'focus-visible:ring-1',
                'focus-visible:ring-inset',
                'focus-visible:ring-ring',
                'focus-visible:outline-hidden',
                'focus-visible:-outline-offset-2'
            );
            expect(edge).not.toHaveClass('outline-none');
        });

        it.each(['Fade in', 'Fade out'])('draw the ring of %s inside, with an outline', (name) => {
            renderStrip();
            const grip = screen.getByRole('slider', { name });

            expect(grip).toHaveClass(
                'focus-visible:ring-1',
                'focus-visible:ring-inset',
                'focus-visible:ring-ring',
                'focus-visible:outline-hidden',
                'focus-visible:-outline-offset-2'
            );
            expect(grip).not.toHaveClass('outline-none');
        });

        it('give the region body an inset ring and an edge that forced colours keep', () => {
            renderStrip();

            expect(findRegionElement()).toHaveClass(
                ...FORCED_EDGE,
                'focus-visible:ring-inset',
                'focus-visible:ring-ring',
                'focus-visible:-outline-offset-2'
            );
            expect(findRegionElement()).not.toHaveClass('forced-colors:focus-visible:outline-2');
        });

        it('give the whole-song band an edge that forced colours keep', () => {
            mocks.layers = oneLayer();
            renderStrip();

            expect(screen.getByRole('row').querySelector('[data-full-range]')).toHaveClass(...FORCED_EDGE);
        });

        it('give the region edge and fade grips a system fill that forced colours keep', () => {
            renderStrip();

            for (const edge of [
                screen.getByRole('separator', { name: 'Region start' }),
                screen.getByRole('separator', { name: 'Region end' }),
            ]) {
                expect(edge).toHaveClass('forced-colors:bg-[CanvasText]');
            }
            for (const grip of [
                screen.getByRole('slider', { name: 'Fade in' }),
                screen.getByRole('slider', { name: 'Fade out' }),
            ]) {
                expect(grip.querySelector('[aria-hidden="true"]')).toHaveClass('forced-colors:bg-[CanvasText]');
            }
        });
    });

    describe('long press and the menu items that add a region', () => {
        const row = () => screen.getByRole('row', { name: 'EQ Layer adjustment layer' });
        const menu = () => within(screen.getByTestId('adjustment-layer-context-menu'));
        const press = (target: Element, clientX: number, pointerType = 'touch') =>
            fireEvent.pointerDown(target, { pointerType, pointerId: 1, clientX, clientY: 10 });
        const holdLongEnough = (): void => {
            act(() => {
                vi.advanceTimersByTime(LONG_PRESS_MS);
            });
        };

        beforeEach(() => {
            vi.useFakeTimers();
            mocks.layers = [layerWithRegion()];
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('opens the layer menu on a long press of the lane', () => {
            renderStrip();
            press(row(), 190);
            holdLongEnough();

            expect(menu().getByText('Remove Layer')).toBeInTheDocument();
            expect(menu().getByText('Add Region Here')).toBeInTheDocument();
        });

        it('opens the region menu on a long press of a region', () => {
            renderStrip();
            press(screen.getByRole('button', { name: /^Adjustment region/ }), 60);
            holdLongEnough();

            expect(menu().getByText('Remove Region')).toBeInTheDocument();
            expect(menu().queryByText('Add Region Here')).not.toBeInTheDocument();
        });

        it.each([
            { on: 'a region', target: () => screen.getByRole('button', { name: /^Adjustment region/ }) },
            { on: 'a fade handle', target: () => screen.getByRole('slider', { name: 'Fade in' }) },
            { on: 'the free lane', target: row },
        ])('keeps the menu of $on open through the mouse press emulated afterwards', ({ target }) => {
            renderStrip();
            press(target(), 60);
            holdLongEnough();

            expect(fireEvent.mouseDown(target(), { button: 0, clientX: 60 })).toBe(false);

            expect(screen.getByTestId('adjustment-layer-context-menu')).toBeInTheDocument();
        });

        it('opens nothing for a held mouse button', () => {
            renderStrip();
            press(row(), 190, 'mouse');
            holdLongEnough();

            expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
        });

        it('adds one region at the pointer beat, floored, from a pointer-opened menu', () => {
            render(<AdjustmentLayerStrip pixelsPerBeat={20} scrollX={20} />);
            fireEvent.contextMenu(row(), { clientX: 190, clientY: 10 });
            expect(menu().queryByText('Add Region at Playhead')).not.toBeInTheDocument();

            fireEvent.click(menu().getByText('Add Region Here'));

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'L1', startBeat: 10, endBeat: 14, blend: 1 },
            });
        });

        it('adds one region at the playhead from a keyboard-opened menu', () => {
            mocks.captureGestureBeat.mockReturnValue(6.5);
            renderStrip();
            fireEvent.keyDown(row(), { key: 'F10', shiftKey: true });
            expect(menu().queryByText('Add Region Here')).not.toBeInTheDocument();

            fireEvent.click(menu().getByText('Add Region at Playhead'));

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'L1', startBeat: 6, endBeat: 10, blend: 1 },
            });
        });
    });

    it('removes a layer from the row remove button', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Remove layer' }));
        expect(findCall('removeAdjustmentLayer')).toMatchObject({
            type: 'removeAdjustmentLayer',
            payload: { layerId: 'L1' },
        });
    });

    it('opens the affected-tracks picker from the row settings button', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Affected tracks' }));
        expect(screen.getByRole('dialog', { name: 'Affected Tracks for EQ Layer' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Affected Tracks for EQ Layer' })).toHaveClass('text-text-name');
    });

    it('describes the affected-tracks picker by its summary and closes it from its own close key', () => {
        mocks.layers = [layerWithRegion()];
        mocks.tracks = [{ id: 't1', name: 'Guitar' }];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Affected tracks' }));
        const dialog = screen.getByRole('dialog');

        expect(dialog).toHaveAccessibleDescription('1 track selected.');
        expect(within(dialog).queryByText('Affected Tracks')).not.toBeInTheDocument();
        expect(within(dialog).getByText('Guitar').closest('label')).toHaveClass('text-[13px]');
        const actions = within(dialog).getAllByRole('button', { name: /^(Clear \(= all below\)|Done)$/ });
        expect(actions.map((action) => action.textContent)).toEqual(['Clear (= all below)', 'Done']);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('opens the affected-tracks picker on its sheet, and Escape closes it', () => {
        mocks.layers = [layerWithRegion()];
        mocks.tracks = [{ id: 't1', name: 'Guitar' }];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Affected tracks' }));
        const dialog = screen.getByRole('dialog');

        expect(dialog).toHaveFocus();
        expect(dialog).toHaveClass('daw-sheet-focus');
        expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(true);
        fireEvent.keyDown(dialog, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('toggles track membership in the affected-tracks picker', () => {
        mocks.layers = [layerWithRegion()];
        mocks.tracks = [
            { id: 't1', name: 'Guitar' },
            { id: 't2', name: 'Bass' },
        ];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Affected tracks' }));
        // t1 is already selected; clicking it removes it.
        const guitarCheckbox = screen.getByLabelText<HTMLInputElement>('Guitar');
        fireEvent.click(guitarCheckbox);
        expect(findCall('setLayerAffectedTracks')).toMatchObject({
            type: 'setLayerAffectedTracks',
            payload: { layerId: 'L1', trackIds: [] },
        });
    });

    it('clears all affected tracks via the clear button', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.click(screen.getByRole('button', { name: 'Affected tracks' }));
        fireEvent.click(screen.getByText('Clear (= all below)'));
        expect(findCall('setLayerAffectedTracks')).toMatchObject({
            type: 'setLayerAffectedTracks',
            payload: { layerId: 'L1', trackIds: [] },
        });
    });

    // The region body is the button that owns the drag, double-click and context-menu handlers.
    const findRegionElement = (): HTMLElement => screen.getByRole('button', { name: /^Adjustment region/ });

    it('opens the parameter inspector on region double-click', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.doubleClick(findRegionElement());
        expect(screen.getByRole('dialog', { name: 'EQ Layer' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'EQ Layer' })).toHaveClass('text-text-name');
    });

    describe('layer parameter inspector', () => {
        beforeEach(() => {
            mocks.layers = [
                layerWithRegion(),
                {
                    ...layerWithRegion(),
                    id: 'L2',
                    name: 'Outro EQ',
                    mix: 0.25,
                    parameters: [{ name: 'Low Gain', value: -6, min: -12, max: 12, unit: 'dB' }],
                    regions: [{ id: 'r2', startBeat: 12, endBeat: 16, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
                },
            ];
        });

        const openInspector = (regionRange: string, layerName: string) => {
            fireEvent.doubleClick(screen.getByRole('button', { name: `Adjustment region, beats ${regionRange}` }));
            return within(screen.getByRole('dialog', { name: layerName }));
        };

        const mixSlider = (inspector: ReturnType<typeof within>) =>
            parameterControl(inspector, 'Mix').getByRole('slider');

        const parameterControl = (inspector: ReturnType<typeof within>, label: string) => {
            // The effect's description can read the same as a parameter's name.
            const control = inspector.getByText(label, { selector: 'span' }).parentElement?.parentElement;
            if (!control) {
                throw new Error(`Missing ${label} parameter control`);
            }
            return within(control);
        };

        it('names Mix and every preset slider after its visible label', () => {
            const expectSliderNameToMatchLabel = (control: ReturnType<typeof within>, label: string) => {
                const visibleName = control.getByText(label).textContent;
                if (!visibleName) {
                    throw new Error(`Missing ${label} visible label`);
                }
                expect(control.getByRole('slider', { name: label })).toHaveAccessibleName(visibleName);
            };

            for (const [effectType, parameters] of Object.entries(EFFECT_PRESETS)) {
                mocks.layers = [
                    {
                        ...layerWithRegion(),
                        name: `${effectType} inspector`,
                        effectType: effectType as AdjustmentEffectType,
                        parameters,
                    },
                ];
                const view = renderStrip();
                const inspector = openInspector('2.00 to 8.00', `${effectType} inspector`);

                expectSliderNameToMatchLabel(parameterControl(inspector, 'Mix'), 'Mix');
                expect(inspector.getAllByRole('slider')).toHaveLength(parameters.length + 1);
                for (const preset of parameters) {
                    expectSliderNameToMatchLabel(parameterControl(inspector, preset.name), preset.name);
                }

                view.unmount();
            }
        });

        it('is headed by the layer’s name, described by its effect and reads Mix as a whole percent', () => {
            renderStrip();
            const inspector = openInspector('12.00 to 16.00', 'Outro EQ');

            expect(inspector.getByRole('heading', { name: 'Outro EQ' })).toBeInTheDocument();
            expect(screen.getByRole('dialog')).toHaveAccessibleDescription('EQ');
            expect(parameterControl(inspector, 'Mix').getByText('25%')).toBeInTheDocument();
        });

        it('opens on its sheet, where an arrow changes nothing and Escape closes it', () => {
            renderStrip();
            openInspector('2.00 to 8.00', 'EQ Layer');
            const dialog = screen.getByRole('dialog');

            expect(dialog).toHaveFocus();
            expect(dialog).toHaveClass('daw-sheet-focus');
            fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(true);
            fireEvent.keyDown(dialog, { key: 'Escape' });
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });

        it('shows saved values and preset defaults for the region opened after dismissal', () => {
            renderStrip();
            const first = openInspector('2.00 to 8.00', 'EQ Layer');

            expect(mixSlider(first)).toHaveAttribute('aria-valuenow', '0.7');
            const firstLowGain = parameterControl(first, 'Low Gain');
            expect(firstLowGain.getByRole('slider')).toHaveAttribute('aria-valuenow', '3');
            expect(firstLowGain.getByText('3.00dB')).toBeInTheDocument();
            const lowCut = parameterControl(first, 'Low Cut');
            expect(lowCut.getByRole('slider')).toHaveAttribute('aria-valuenow', '80');
            expect(lowCut.getByText('80.00Hz')).toBeInTheDocument();

            fireEvent.keyDown(first.getByRole('button', { name: 'Close' }), { key: 'Escape' });
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

            const second = openInspector('12.00 to 16.00', 'Outro EQ');
            expect(mixSlider(second)).toHaveAttribute('aria-valuenow', '0.25');
            const secondLowGain = parameterControl(second, 'Low Gain');
            expect(secondLowGain.getByRole('slider')).toHaveAttribute('aria-valuenow', '-6');
            expect(secondLowGain.getByText('-6.00dB')).toBeInTheDocument();
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });

        it('dispatches mix and parameter keyboard edits only for the inspected layer', () => {
            renderStrip();
            const first = openInspector('2.00 to 8.00', 'EQ Layer');
            fireEvent.keyDown(mixSlider(first), { key: 'End' });
            fireEvent.keyDown(parameterControl(first, 'Low Gain').getByRole('slider'), { key: 'Home' });

            fireEvent.click(first.getByRole('button', { name: 'Close' }));
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

            const second = openInspector('12.00 to 16.00', 'Outro EQ');
            const secondMix = mixSlider(second);
            expect(secondMix).toHaveAttribute('aria-valuenow', '0.25');
            expect(parameterControl(second, 'Low Gain').getByRole('slider')).toHaveAttribute('aria-valuenow', '-6');
            fireEvent.keyDown(secondMix, { key: 'Home' });
            fireEvent.keyDown(parameterControl(second, 'Low Cut').getByRole('slider'), { key: 'End' });

            expect(mocks.executeUserAppAction.mock.calls).toEqual([
                [{ type: 'setLayerMix', payload: { layerId: 'L1', mix: 1 } }],
                [{ type: 'setLayerParameter', payload: { layerId: 'L1', paramName: 'Low Gain', value: -12 } }],
                [{ type: 'setLayerMix', payload: { layerId: 'L2', mix: 0 } }],
                [{ type: 'setLayerParameter', payload: { layerId: 'L2', paramName: 'Low Cut', value: 500 } }],
            ]);
        });
    });

    it('removes a region from the region context menu', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.contextMenu(findRegionElement(), { clientX: 100, clientY: 100 });
        fireEvent.click(screen.getByText('Remove Region'));
        expect(findCall('removeAdjustmentRegion')).toMatchObject({
            type: 'removeAdjustmentRegion',
            payload: { layerId: 'L1', regionId: 'r1' },
        });
    });

    it('opens the inspector from the region context menu', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        fireEvent.contextMenu(findRegionElement(), { clientX: 100, clientY: 100 });
        fireEvent.click(screen.getByText('Edit Layer Parameters…'));
        expect(screen.getByRole('dialog', { name: 'EQ Layer' })).toBeInTheDocument();
    });

    it('ignores a non-primary-button lane click for region creation', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        const regionEl = screen.getByRole('row', { name: 'EQ Layer adjustment layer' });
        fireEvent.click(regionEl, { altKey: true, button: 2, clientX: 200 });
        expect(
            mocks.executeUserAppAction.mock.calls.some((c) => (c[0] as { type: string }).type === 'addAdjustmentRegion')
        ).toBe(false);
    });

    it('ignores a plain (non-alt) lane click for region creation', () => {
        mocks.layers = [layerWithRegion()];
        renderStrip();
        const regionEl = screen.getByRole('row', { name: 'EQ Layer adjustment layer' });
        fireEvent.click(regionEl, { altKey: false, button: 0, clientX: 200 });
        expect(
            mocks.executeUserAppAction.mock.calls.some((c) => (c[0] as { type: string }).type === 'addAdjustmentRegion')
        ).toBe(false);
    });

    // Region/fade drags attach window-level mousemove/mouseup listeners. We
    // capture them so we can drive the drag and assert the committed command.
    const captureWindowListeners = () => {
        const moves: Array<(e: { clientX: number }) => void> = [];
        const ups: Array<(e: { button: number }) => void> = [];
        const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation(((
            type: string,
            listener: (...args: never[]) => void
        ) => {
            if (type === 'mousemove') {
                moves.push(listener as unknown as (e: { clientX: number }) => void);
            } else if (type === 'mouseup') {
                ups.push(listener as unknown as (e: { button: number }) => void);
            }
        }) as typeof window.addEventListener);
        return {
            move: (clientX: number) => {
                for (const m of moves) {
                    m({ clientX });
                }
            },
            up: () => {
                for (const u of ups) {
                    u({ button: 0 });
                }
            },
            restore: () => addSpy.mockRestore(),
        };
    };

    it('commits a region move drag to moveAdjustmentRegion', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        fireEvent.mouseDown(findRegionElement(), { button: 0, clientX: 100 });
        // pixelsPerBeat=20 → 40px = 2 beats; move shifts start 2->4, end 8->10.
        drag.move(140);
        drag.up();
        expect(findCall('moveAdjustmentRegion')).toMatchObject({
            type: 'moveAdjustmentRegion',
            payload: { regionId: 'r1', startBeat: 4, endBeat: 10 },
        });
    });

    it('commits a resizeStart drag from the left resize handle', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        const handles = document.querySelectorAll('.cursor-ew-resize');
        fireEvent.mouseDown(handles[0]!, { button: 0, clientX: 100 });
        drag.move(140);
        drag.up();
        expect(findCall('moveAdjustmentRegion')).toMatchObject({
            type: 'moveAdjustmentRegion',
            payload: { regionId: 'r1', startBeat: 4, endBeat: 8 },
        });
    });

    it('commits a resizeEnd drag from the right resize handle', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        const handles = document.querySelectorAll('.cursor-ew-resize');
        fireEvent.mouseDown(handles[1]!, { button: 0, clientX: 100 });
        drag.move(140);
        drag.up();
        expect(findCall('moveAdjustmentRegion')).toMatchObject({
            type: 'moveAdjustmentRegion',
            payload: { regionId: 'r1', startBeat: 2, endBeat: 10 },
        });
    });

    it('does not commit a region move below the minimum drag threshold', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        fireEvent.mouseDown(findRegionElement(), { button: 0, clientX: 100 });
        drag.move(101); // < MIN_DRAG_PX (3)
        drag.up();
        expect(
            mocks.executeUserAppAction.mock.calls.some(
                (c) => (c[0] as { type: string }).type === 'moveAdjustmentRegion'
            )
        ).toBe(false);
    });

    it('commits a fadeIn drag to setLayerFades', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        fireEvent.mouseDown(screen.getByRole('slider', { name: 'Fade in' }), { button: 0, clientX: 100 });
        // +40px at 20ppb = +2 beats: fadeIn 1->3 (capped at width-fadeOut=6-1=5).
        drag.move(140);
        drag.up();
        expect(findCall('setLayerFades')).toMatchObject({
            type: 'setLayerFades',
            payload: { regionId: 'r1', fadeInBeats: 3, fadeOutBeats: 1 },
        });
    });

    it('commits a fadeOut drag to setLayerFades', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        fireEvent.mouseDown(screen.getByRole('slider', { name: 'Fade out' }), { button: 0, clientX: 100 });
        // +40px at 20ppb = +2 beats: fadeOut 1 - 2 = -1, clamped to 0.
        drag.move(140);
        drag.up();
        expect(findCall('setLayerFades')).toMatchObject({
            type: 'setLayerFades',
            payload: { regionId: 'r1', fadeInBeats: 1, fadeOutBeats: 0 },
        });
    });

    it('ignores a non-primary-button region drag start', () => {
        mocks.layers = [layerWithRegion()];
        const drag = captureWindowListeners();
        renderStrip();
        fireEvent.mouseDown(findRegionElement(), { button: 2, clientX: 100 });
        drag.move(200);
        drag.up();
        expect(
            mocks.executeUserAppAction.mock.calls.some(
                (c) => (c[0] as { type: string }).type === 'moveAdjustmentRegion'
            )
        ).toBe(false);
    });

    describe('a drag that has passed the threshold', () => {
        /** The region runs from beat 2 to 8 with fades of one beat. */
        const drive = (grab: () => Element, pixelsPerBeat: number, moves: number[]): void => {
            mocks.layers = [layerWithRegion()];
            adjustmentLayerStore.set({ layers: mocks.layers });
            const drag = captureWindowListeners();
            render(<AdjustmentLayerStrip pixelsPerBeat={pixelsPerBeat} scrollX={0} />);
            fireEvent.mouseDown(grab(), { button: 0, clientX: 100 });
            for (const clientX of moves) {
                drag.move(clientX);
            }
            drag.up();
        };
        const resizeHandle = (side: 0 | 1) => (): Element => document.querySelectorAll('.cursor-ew-resize')[side]!;
        const slider = (name: string) => (): Element => screen.getByRole('slider', { name });

        it.each([
            { drag: 'a move', grab: findRegionElement, startBeat: 2 + 1 / 20, endBeat: 2 + 1 / 20 + 6 },
            { drag: 'a start resize', grab: resizeHandle(0), startBeat: 2 + 1 / 20, endBeat: 8 },
            { drag: 'an end resize', grab: resizeHandle(1), startBeat: 2, endBeat: 8 + 1 / 20 },
        ])('follows $drag back to one pixel from its press', ({ grab, startBeat, endBeat }) => {
            drive(grab, 20, [140, 101]);

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'moveAdjustmentRegion',
                payload: { regionId: 'r1', startBeat, endBeat },
            });
        });

        it.each([
            { name: 'Fade in', fadeInBeats: 1 + 1 / 20, fadeOutBeats: 1 },
            { name: 'Fade out', fadeInBeats: 1, fadeOutBeats: 1 - 1 / 20 },
        ])('follows $name back to one pixel from its press', ({ name, fadeInBeats, fadeOutBeats }) => {
            drive(slider(name), 20, [140, 101]);

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setLayerFades',
                payload: { regionId: 'r1', fadeInBeats, fadeOutBeats },
            });
        });

        it('starts by the full distance from the press, not by what is past the threshold', () => {
            drive(findRegionElement, 20, [103]);

            expect(findCall('moveAdjustmentRegion')).toMatchObject({ payload: { startBeat: 2 + 3 / 20 } });
        });

        it('follows one pixel at a high zoom', () => {
            drive(findRegionElement, 200, [500, 101]);

            expect(findCall('moveAdjustmentRegion')).toMatchObject({ payload: { startBeat: 2 + 1 / 200 } });
        });
    });

    describe('what a fade or region drag may write', () => {
        /** Fades of four beats each on a region of six, which no drag could have made. */
        const overfaded = (): MockLayer => ({
            ...layerWithRegion(),
            regions: [{ id: 'r1', startBeat: 2, endBeat: 8, blend: 1, fadeInBeats: 4, fadeOutBeats: 4 }],
        });

        it.each(['Fade in', 'Fade out'])('leaves fades that do not fit alone on a vertical wobble of %s', (name) => {
            mocks.layers = [overfaded()];
            const drag = captureWindowListeners();
            renderStrip();

            fireEvent.mouseDown(screen.getByRole('slider', { name }), { button: 0, clientX: 100 });
            drag.move(100);
            drag.up();

            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });

        it.each(['Fade in', 'Fade out'])('leaves fades that do not fit alone after %s out and back', (name) => {
            mocks.layers = [overfaded()];
            const drag = captureWindowListeners();
            renderStrip();

            fireEvent.mouseDown(screen.getByRole('slider', { name }), { button: 0, clientX: 100 });
            drag.move(140);
            drag.move(100);
            drag.up();

            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });

        it('drops the drag of a region that was edited while it was held', () => {
            mocks.layers = [layerWithRegion()];
            const drag = captureWindowListeners();
            renderStrip();
            fireEvent.mouseDown(findRegionElement(), { button: 0, clientX: 100 });
            drag.move(140);
            const layer = layerWithRegion();
            adjustmentLayerStore.set({ layers: [{ ...layer, regions: [{ ...layer.regions[0]!, endBeat: 12 }] }] });

            drag.up();

            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });
    });

    describe('full-range sentinel (finding #55)', () => {
        it('is frozen so a stray write cannot mutate the shared singleton', () => {
            expect(Object.isFrozen(EMPTY_RANGE_SENTINEL)).toBe(true);
            expect(Object.isFrozen(DEFAULT_FULL_RANGE_REGION)).toBe(true);

            // A write to a region's startBeat must not corrupt the shared object
            // used for every region-less layer. In strict mode this throws.
            expect(() => {
                (EMPTY_RANGE_SENTINEL as { startBeat: number }).startBeat = 999;
            }).toThrow(TypeError);
            expect(EMPTY_RANGE_SENTINEL.startBeat).toBe(0);
        });
    });

    describe('keyboard operation', () => {
        const secondLayer = (): MockLayer => ({ ...layerWithRegion(), id: 'L2', name: 'Pan Layer', regions: [] });
        const getLayerRow = (name: string) => screen.getByRole('row', { name: `${name} adjustment layer` });
        const getEdge = (name: 'Region start' | 'Region end') => screen.getByRole('separator', { name });

        beforeEach(() => {
            playheadPositionRef.current = 0;
            mocks.captureGestureBeat.mockReturnValue(0);
        });

        it('lays the layer rows out as a grid with one tab stop that arrows move', () => {
            mocks.layers = [layerWithRegion(), secondLayer()];
            renderStrip();

            expect(screen.getByRole('grid', { name: 'Adjustment layer lanes' })).toContainElement(
                getLayerRow('EQ Layer')
            );
            expect(getLayerRow('EQ Layer')).toHaveAttribute('tabindex', '0');
            expect(getLayerRow('Pan Layer')).toHaveAttribute('tabindex', '-1');

            getLayerRow('EQ Layer').focus();
            expect(fireEvent.keyDown(getLayerRow('EQ Layer'), { key: 'ArrowDown' })).toBe(false);

            expect(getLayerRow('Pan Layer')).toHaveFocus();
            expect(getLayerRow('Pan Layer')).toHaveAttribute('tabindex', '0');
            expect(getLayerRow('EQ Layer')).toHaveAttribute('tabindex', '-1');
        });

        it('adds a region at the key press’s gesture beat on Enter and leaves Space to the transport', () => {
            mocks.layers = [layerWithRegion()];
            // The latest-value channel holds another beat than the press; the
            // region must start where the gesture clock stamps the press.
            playheadPositionRef.current = 2.25;
            mocks.captureGestureBeat.mockReturnValue(6.5);
            renderStrip();

            expect(fireEvent.keyDown(getLayerRow('EQ Layer'), { key: ' ' })).toBe(true);
            expect(fireEvent.keyDown(getLayerRow('EQ Layer'), { key: 'Enter' })).toBe(false);

            expect(findCall('addAdjustmentRegion')).toEqual({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'L1', startBeat: 6, endBeat: 10, blend: 1 },
            });
        });

        it('opens the inspector on Space on a focused region, as on Enter', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(fireEvent.keyDown(findRegionElement(), { key: ' ' })).toBe(false);

            expect(screen.getByRole('dialog', { name: 'EQ Layer' })).toBeInTheDocument();
        });

        it('opens the layer menu from the keyboard with focus inside it, and Escape closes it', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(fireEvent.keyDown(getLayerRow('EQ Layer'), { key: 'F10', shiftKey: true })).toBe(false);

            const menu = screen.getByTestId('adjustment-layer-context-menu');
            expect(menu).toHaveAttribute('role', 'menu');
            expect(menu).toContainElement(document.activeElement as HTMLElement);
            expect(within(menu).getByText('Disable Layer')).toBeInTheDocument();

            fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
            expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
        });

        it('opens the region menu on the menu key and the inspector on Enter', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(fireEvent.keyDown(findRegionElement(), { key: 'ContextMenu' })).toBe(false);
            expect(
                within(screen.getByTestId('adjustment-layer-context-menu')).getByText('Remove Region')
            ).toBeInTheDocument();

            fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
            expect(fireEvent.keyDown(findRegionElement(), { key: 'Enter' })).toBe(false);
            expect(screen.getByRole('dialog', { name: 'EQ Layer' })).toBeInTheDocument();
        });

        it.each([
            { key: 'ArrowRight', shiftKey: false, startBeat: 2.25, endBeat: 8.25 },
            { key: 'ArrowLeft', shiftKey: true, startBeat: 1, endBeat: 7 },
        ])(
            'moves the region by $key (shift: $shiftKey), keeping its length',
            ({ key, shiftKey, startBeat, endBeat }) => {
                mocks.layers = [layerWithRegion()];
                renderStrip();

                expect(fireEvent.keyDown(findRegionElement(), { key, shiftKey })).toBe(false);

                expect(findCall('moveAdjustmentRegion')).toEqual({
                    type: 'moveAdjustmentRegion',
                    payload: { regionId: 'r1', startBeat, endBeat },
                });
            }
        );

        it('keeps the region cell out of click focus so a click on its border lands on the layer row', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();
            const cell = findRegionElement().closest('[role="gridcell"]');
            if (!(cell instanceof HTMLElement)) {
                throw new TypeError('region cell not found');
            }

            // A pointer-down focuses the nearest focusable element at or above its target, so the row
            // must be the first one over the cell for the click to land on the layer.
            expect(cell.closest('[tabindex]')).toBe(screen.getByRole('row'));

            cell.focus();

            expect(cell).not.toHaveAttribute('tabindex');
            expect(cell).not.toHaveFocus();
        });

        it('draws the region’s tint and top line on the handler-carrying band, never on the handler-free cell', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();
            const band = findRegionElement();
            const cell = band.closest('[role="gridcell"]');

            expect(cell?.className).not.toMatch(/\bshadow-|\bbg-/u);
            expect(band).toHaveClass(SIGNAL_SECTION_TINT_CLASS, SIGNAL_SHEER_BASE_CLASS);
            expect(`${cell?.className ?? ''} ${band.className}`).not.toMatch(/\brounded/u);
            expect(band).not.toHaveClass('border');
            // The band covers the cell's whole box, so no drawn pixel of the region lacks the handlers.
            expect(band).toHaveClass('inset-0');
            fireEvent.contextMenu(band, { clientX: 100, clientY: 100 });
            expect(screen.getByText('Remove Region')).toBeInTheDocument();
        });

        it('gives each band its own layer’s colour for that line, through --signal', () => {
            const colors = ['#ff0000', '#00ff00'];
            mocks.layers = colors.map((color, index) => ({
                ...layerWithRegion(),
                id: `L${index + 1}`,
                name: `Layer ${index + 1}`,
                color,
                regions: [{ id: `r${index + 1}`, startBeat: 2, endBeat: 8, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
            }));
            renderStrip();

            /** What `var(--signal)` resolves to on an element: its own value, else the nearest ancestor's. */
            const inheritedSignal = (start: HTMLElement): string => {
                let element: HTMLElement | null = start;
                while (element && element.style.getPropertyValue('--signal') === '') {
                    element = element.parentElement;
                }
                return element?.style.getPropertyValue('--signal') ?? '';
            };
            const signals = screen.getAllByRole('button', { name: /^Adjustment region/ }).map(inheritedSignal);

            const expected = colors.map((color) => signalColorStyle(color)['--signal']);
            expect(signals).toEqual(expected);
            expect(expected[0]).not.toBe(expected[1]);
        });

        it('opens the region menu, not the layer menu, on a right-click of a region edge', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            fireEvent.contextMenu(getEdge('Region start'), { clientX: 100, clientY: 100 });

            const menu = screen.getByTestId('adjustment-layer-context-menu');
            expect(within(menu).getByText('Remove Region')).toBeInTheDocument();
            expect(within(menu).queryByText(/^Add Region/)).not.toBeInTheDocument();
        });

        it('opens the inspector on a double-click of a fade handle', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Fade in' }));

            expect(screen.getByRole('dialog', { name: 'EQ Layer' })).toBeInTheDocument();
        });

        it('removes the focused region on Delete', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(fireEvent.keyDown(findRegionElement(), { key: 'Delete' })).toBe(false);

            expect(findCall('removeAdjustmentRegion')).toEqual({
                type: 'removeAdjustmentRegion',
                payload: { layerId: 'L1', regionId: 'r1' },
            });
        });

        it('exposes each edge as a focusable separator carrying its beat', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(getEdge('Region start')).toHaveAttribute('tabindex', '0');
            expect(getEdge('Region start')).toHaveAttribute('aria-valuenow', '2');
            expect(getEdge('Region start')).toHaveAttribute('aria-valuemax', '7.75');
            expect(getEdge('Region end')).toHaveAttribute('aria-valuenow', '8');
            expect(getEdge('Region end')).toHaveAttribute('aria-valuemin', '2.25');
        });

        it('draws the focus ring of a layer row on its own layer in the focus colour', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(getLayerRow('EQ Layer')).toHaveClass('focus-visible:after:ring-1', 'after:ring-ring');
        });

        it('draws the focus ring of each region edge in the focus colour', () => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            for (const edge of [getEdge('Region start'), getEdge('Region end')]) {
                expect(edge).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
            }
        });

        it.each([
            { edge: 'Region start' as const, key: 'ArrowRight', shiftKey: false, startBeat: 2.25, endBeat: 8 },
            { edge: 'Region start' as const, key: 'ArrowLeft', shiftKey: true, startBeat: 1, endBeat: 8 },
            { edge: 'Region end' as const, key: 'ArrowLeft', shiftKey: false, startBeat: 2, endBeat: 7.75 },
            { edge: 'Region end' as const, key: 'ArrowRight', shiftKey: true, startBeat: 2, endBeat: 9 },
        ])('resizes from $edge on $key (shift: $shiftKey)', ({ edge, key, shiftKey, startBeat, endBeat }) => {
            mocks.layers = [layerWithRegion()];
            renderStrip();

            expect(fireEvent.keyDown(getEdge(edge), { key, shiftKey })).toBe(false);

            expect(findCall('moveAdjustmentRegion')).toEqual({
                type: 'moveAdjustmentRegion',
                payload: { regionId: 'r1', startBeat, endBeat },
            });
        });

        it('never resizes a region below its minimum length from either edge', () => {
            mocks.layers = [
                {
                    ...layerWithRegion(),
                    regions: [{ id: 'r1', startBeat: 10, endBeat: 10.5, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                },
            ];
            renderStrip();

            fireEvent.keyDown(getEdge('Region start'), { key: 'ArrowRight', shiftKey: true });
            fireEvent.keyDown(getEdge('Region end'), { key: 'ArrowLeft', shiftKey: true });

            const actions = mocks.executeUserAppAction.mock.calls.map(
                (call) => call[0] as { type: string; payload: unknown }
            );
            const moves = actions.filter((action) => action.type === 'moveAdjustmentRegion');
            expect(moves.map((action) => action.payload)).toEqual([
                { regionId: 'r1', startBeat: 10.25, endBeat: 10.5 },
                { regionId: 'r1', startBeat: 10, endBeat: 10.25 },
            ]);
        });

        describe('fade sliders keyboard and ARIA contract', () => {
            const getFade = (name: 'Fade in' | 'Fade out') => screen.getByRole('slider', { name });
            const seedFadeRegion = (fadeInBeats: number, fadeOutBeats: number, startBeat = 2, endBeat = 8) => {
                mocks.layers = [
                    {
                        ...layerWithRegion(),
                        regions: [{ id: 'r1', startBeat, endBeat, blend: 1, fadeInBeats, fadeOutBeats }],
                    },
                ];
            };

            it('exposes both fade grips as focusable horizontal sliders with full ARIA attributes', () => {
                seedFadeRegion(1, 2, 2, 8);
                renderStrip();

                const fadeIn = getFade('Fade in');
                expect(fadeIn).toHaveAttribute('tabindex', '0');
                expect(fadeIn).toHaveAttribute('aria-orientation', 'horizontal');
                expect(fadeIn).toHaveAttribute('aria-valuemin', '0');
                expect(fadeIn).toHaveAttribute('aria-valuemax', '4');
                expect(fadeIn).toHaveAttribute('aria-valuenow', '1');
                expect(fadeIn).toHaveAttribute('aria-valuetext', '1.00 beats');
                expect(fadeIn).toHaveAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Home End');
                expect(fadeIn).toHaveAttribute('data-header-item', 'true');

                const fadeOut = getFade('Fade out');
                expect(fadeOut).toHaveAttribute('tabindex', '0');
                expect(fadeOut).toHaveAttribute('aria-orientation', 'horizontal');
                expect(fadeOut).toHaveAttribute('aria-valuemin', '0');
                expect(fadeOut).toHaveAttribute('aria-valuemax', '5');
                expect(fadeOut).toHaveAttribute('aria-valuenow', '2');
                expect(fadeOut).toHaveAttribute('aria-valuetext', '2.00 beats');
                expect(fadeOut).toHaveAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Home End');
                expect(fadeOut).toHaveAttribute('data-header-item', 'true');
            });

            it.each([
                { name: 'Fade in' as const, key: 'ArrowRight', shiftKey: false, fadeInBeats: 1.25, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowUp', shiftKey: false, fadeInBeats: 1.25, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowRight', shiftKey: true, fadeInBeats: 2, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowUp', shiftKey: true, fadeInBeats: 2, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowLeft', shiftKey: false, fadeInBeats: 0.75, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowDown', shiftKey: false, fadeInBeats: 0.75, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowLeft', shiftKey: true, fadeInBeats: 0, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'ArrowDown', shiftKey: true, fadeInBeats: 0, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'Home', shiftKey: false, fadeInBeats: 0, fadeOutBeats: 2 },
                { name: 'Fade in' as const, key: 'End', shiftKey: false, fadeInBeats: 4, fadeOutBeats: 2 },
                { name: 'Fade out' as const, key: 'ArrowRight', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 2.25 },
                { name: 'Fade out' as const, key: 'ArrowUp', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 2.25 },
                { name: 'Fade out' as const, key: 'ArrowRight', shiftKey: true, fadeInBeats: 1, fadeOutBeats: 3 },
                { name: 'Fade out' as const, key: 'ArrowUp', shiftKey: true, fadeInBeats: 1, fadeOutBeats: 3 },
                { name: 'Fade out' as const, key: 'ArrowLeft', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 1.75 },
                { name: 'Fade out' as const, key: 'ArrowDown', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 1.75 },
                { name: 'Fade out' as const, key: 'ArrowLeft', shiftKey: true, fadeInBeats: 1, fadeOutBeats: 1 },
                { name: 'Fade out' as const, key: 'ArrowDown', shiftKey: true, fadeInBeats: 1, fadeOutBeats: 1 },
                { name: 'Fade out' as const, key: 'Home', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 0 },
                { name: 'Fade out' as const, key: 'End', shiftKey: false, fadeInBeats: 1, fadeOutBeats: 5 },
            ])('updates $name on $key (shift: $shiftKey)', ({ name, key, shiftKey, fadeInBeats, fadeOutBeats }) => {
                seedFadeRegion(1, 2, 2, 8);
                renderStrip();

                expect(fireEvent.keyDown(getFade(name), { key, shiftKey })).toBe(false);

                expect(findCall('setLayerFades')).toEqual({
                    type: 'setLayerFades',
                    payload: { regionId: 'r1', fadeInBeats, fadeOutBeats },
                });
            });

            it('clamps fade adjustments so fades never go negative or overlap', () => {
                seedFadeRegion(0.25, 5.5, 2, 8);
                renderStrip();

                fireEvent.keyDown(getFade('Fade in'), { key: 'ArrowLeft', shiftKey: true });
                fireEvent.keyDown(getFade('Fade in'), { key: 'ArrowRight', shiftKey: true });
                fireEvent.keyDown(getFade('Fade out'), { key: 'ArrowRight', shiftKey: true });

                const actions = mocks.executeUserAppAction.mock.calls.map(
                    (call) => call[0] as { type: string; payload: unknown }
                );
                const fadeActions = actions.filter((action) => action.type === 'setLayerFades');
                const calls = fadeActions.map((action) => action.payload);

                expect(calls).toEqual([
                    { regionId: 'r1', fadeInBeats: 0, fadeOutBeats: 5.5 },
                    { regionId: 'r1', fadeInBeats: 0.5, fadeOutBeats: 5.5 },
                    { regionId: 'r1', fadeInBeats: 0.25, fadeOutBeats: 5.75 },
                ]);
            });

            it('does not shrink an overfaded region on increment, and clamps downward on decrement', () => {
                seedFadeRegion(5, 3, 2, 8);
                renderStrip();

                expect(fireEvent.keyDown(getFade('Fade in'), { key: 'ArrowRight' })).toBe(false);
                expect(fireEvent.keyDown(getFade('Fade in'), { key: 'ArrowUp' })).toBe(false);
                expect(fireEvent.keyDown(getFade('Fade in'), { key: 'End' })).toBe(false);
                expect(mocks.executeUserAppAction).not.toHaveBeenCalled();

                expect(fireEvent.keyDown(getFade('Fade in'), { key: 'ArrowLeft' })).toBe(false);
                expect(findCall('setLayerFades')).toEqual({
                    type: 'setLayerFades',
                    payload: { regionId: 'r1', fadeInBeats: 3, fadeOutBeats: 3 },
                });
            });

            it.each([
                { name: 'Fade in' as const, fadeIn: 0, fadeOut: 2, key: 'ArrowLeft' },
                { name: 'Fade in' as const, fadeIn: 0, fadeOut: 2, key: 'Home' },
                { name: 'Fade in' as const, fadeIn: 4, fadeOut: 2, key: 'ArrowRight' },
                { name: 'Fade in' as const, fadeIn: 4, fadeOut: 2, key: 'End' },
                { name: 'Fade out' as const, fadeIn: 2, fadeOut: 0, key: 'ArrowLeft' },
                { name: 'Fade out' as const, fadeIn: 2, fadeOut: 0, key: 'Home' },
                { name: 'Fade out' as const, fadeIn: 2, fadeOut: 4, key: 'ArrowRight' },
                { name: 'Fade out' as const, fadeIn: 2, fadeOut: 4, key: 'End' },
            ])(
                'dispatches nothing when $name is already at its boundary for $key',
                ({ name, fadeIn, fadeOut, key }) => {
                    seedFadeRegion(fadeIn, fadeOut, 2, 8);
                    renderStrip();

                    expect(fireEvent.keyDown(getFade(name), { key })).toBe(false);
                    expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
                }
            );

            it.each([
                { label: 'Alt+ArrowRight', init: { key: 'ArrowRight', altKey: true } },
                { label: 'Ctrl+ArrowRight', init: { key: 'ArrowRight', ctrlKey: true } },
                { label: 'Meta+ArrowRight', init: { key: 'ArrowRight', metaKey: true } },
                { label: 'Alt+Home', init: { key: 'Home', altKey: true } },
                { label: 'Ctrl+End', init: { key: 'End', ctrlKey: true } },
                { label: 'Shift+Home', init: { key: 'Home', shiftKey: true } },
                { label: 'Shift+End', init: { key: 'End', shiftKey: true } },
                { label: 'Space', init: { key: ' ' } },
                { label: 'Enter', init: { key: 'Enter' } },
            ])('leaves $label unclaimed without dispatching', ({ init }) => {
                seedFadeRegion(1, 2, 2, 8);
                renderStrip();

                expect(fireEvent.keyDown(getFade('Fade in'), init)).toBe(true);
                expect(fireEvent.keyDown(getFade('Fade out'), init)).toBe(true);
                expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            });

            it.each([
                { label: 'Delete', init: { key: 'Delete' } },
                { label: 'Backspace', init: { key: 'Backspace' } },
                { label: 'Cmd+Backspace', init: { key: 'Backspace', metaKey: true } },
            ])('claims $label on both fade sliders without dispatching', ({ init }) => {
                seedFadeRegion(1, 2, 2, 8);
                renderStrip();

                expect(fireEvent.keyDown(getFade('Fade in'), init)).toBe(false);
                expect(fireEvent.keyDown(getFade('Fade out'), init)).toBe(false);
                expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            });

            it('updates aria-valuemax live during an edge resize drag preview', () => {
                seedFadeRegion(1, 1, 2, 8);
                renderStrip();

                expect(getFade('Fade in')).toHaveAttribute('aria-valuemax', '5');
                expect(getFade('Fade out')).toHaveAttribute('aria-valuemax', '5');

                const endEdge = getEdge('Region end');
                fireEvent.mouseDown(endEdge, { button: 0, clientX: 80 });
                fireEvent.mouseMove(window, { clientX: 120 });

                expect(getFade('Fade in')).toHaveAttribute('aria-valuemax', '7');
                expect(getFade('Fade out')).toHaveAttribute('aria-valuemax', '7');

                fireEvent.mouseUp(window);
            });
        });
    });
});

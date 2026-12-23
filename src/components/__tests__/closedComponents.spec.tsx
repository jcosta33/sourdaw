import { type ComponentProps } from 'react';

import { describe, expectTypeOf, it } from 'vitest';

import { DawBlockedState } from '../daw/DawBlockedState';
import { DawChannelStripShell } from '../daw/DawChannelStripShell';
import { DawCompactCheckbox } from '../daw/DawCompactCheckbox';
import { DawEffectDisclosure } from '../daw/DawEffectDisclosure';
import { DawEmptyState } from '../daw/DawEmptyState';
import { DawGridHeaderCell } from '../daw/DawGridHeaderCell';
import { DawHierarchyRow } from '../daw/DawHierarchyRow';
import { DawMenuInlineEditor } from '../daw/DawMenuInlineEditor';
import { DawMenuDisabledRow } from '../daw/DawMenuParts';
import { DawMetricCluster } from '../daw/DawMetricCluster';
import { DawMiniSectionHeader } from '../daw/DawMiniSectionHeader';
import { DawPluginMetricStrip } from '../daw/DawPluginMetricStrip';
import { DawPluginRail } from '../daw/DawPluginRail';
import { DawPluginReadoutList } from '../daw/DawPluginReadoutList';
import { DawTransportCluster } from '../daw/DawTransportCluster';
import { Fader } from '../daw/Fader';
import { MechanicalSwitch } from '../daw/MechanicalSwitch';
import { MixerStripValue } from '../daw/MixerStripValue';
import { ValueField } from '../daw/ValueField';
import { ADSREnvelope } from '../daw/visualizers/ADSREnvelope';
import { CompressorCurve } from '../daw/visualizers/CompressorCurve';
import { DelayTaps } from '../daw/visualizers/DelayTaps';
import { DistortionCurve } from '../daw/visualizers/DistortionCurve';
import { EQCurve } from '../daw/visualizers/EQCurve';
import { FilterResponse } from '../daw/visualizers/FilterResponse';
import { OscillatorWaveform } from '../daw/visualizers/OscillatorWaveform';
import { ReverbDecay } from '../daw/visualizers/ReverbDecay';
import { BipolarSlider } from '../ui/bipolar-slider';
import { TooltipContent } from '../ui/tooltip';

/** What a caller may pass as `className` or `style`; a closed component leaves nothing. */
type Styling<Props extends { className?: unknown; style?: unknown }> = NonNullable<Props['className'] | Props['style']>;

describe('closed components', () => {
    it('refuse className and style from callers', () => {
        // @ts-expect-error a native element takes both, so the check below can fail
        expectTypeOf<Styling<ComponentProps<'button'>>>().toBeNever();

        expectTypeOf<Styling<ComponentProps<typeof ADSREnvelope>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof BipolarSlider>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof CompressorCurve>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawBlockedState>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawChannelStripShell>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawCompactCheckbox>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawEffectDisclosure>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawEmptyState>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawGridHeaderCell>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawHierarchyRow>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawMenuDisabledRow>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawMenuInlineEditor>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawMetricCluster>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawMiniSectionHeader>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawPluginMetricStrip>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawPluginRail>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawPluginReadoutList>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DawTransportCluster>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DelayTaps>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof DistortionCurve>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof EQCurve>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof Fader>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof FilterResponse>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof MechanicalSwitch>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof MixerStripValue>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof OscillatorWaveform>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof ReverbDecay>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof TooltipContent>>>().toBeNever();
        expectTypeOf<Styling<ComponentProps<typeof ValueField>>>().toBeNever();
    });
});

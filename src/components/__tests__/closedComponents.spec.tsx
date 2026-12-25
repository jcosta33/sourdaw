import { type ComponentProps } from 'react';

import { describe, expect, it } from 'vitest';

import { type ClosedProps } from '../closedProps';
import { DawBlockedState } from '../daw/DawBlockedState';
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
import { Switch } from '../ui/switch';
import { TooltipContent } from '../ui/tooltip';

function exerciseStylingRefusals(): void {
    // A native element takes both, so the refusals below are about the component.
    void ('p-4' satisfies ComponentProps<'button'>['className']);
    void ({ color: 'red' } satisfies ComponentProps<'button'>['style']);

    // The refusals below would also hold with the two keys left out of the type, which would let a spread object
    // carry styling through. These two lines compile only while `ClosedProps` declares both.
    void (undefined satisfies ClosedProps<ComponentProps<'button'>>['className']);
    void (undefined satisfies ClosedProps<ComponentProps<'button'>>['style']);

    // @ts-expect-error -- ADSREnvelope owns its classes.
    void ('p-4' satisfies ComponentProps<typeof ADSREnvelope>['className']);
    // @ts-expect-error -- ADSREnvelope owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof ADSREnvelope>['style']);
    // @ts-expect-error -- BipolarSlider owns its classes.
    void ('p-4' satisfies ComponentProps<typeof BipolarSlider>['className']);
    // @ts-expect-error -- BipolarSlider owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof BipolarSlider>['style']);
    // @ts-expect-error -- CompressorCurve owns its classes.
    void ('p-4' satisfies ComponentProps<typeof CompressorCurve>['className']);
    // @ts-expect-error -- CompressorCurve owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof CompressorCurve>['style']);
    // @ts-expect-error -- DawBlockedState owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawBlockedState>['className']);
    // @ts-expect-error -- DawBlockedState owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawBlockedState>['style']);
    // @ts-expect-error -- DawCompactCheckbox owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawCompactCheckbox>['className']);
    // @ts-expect-error -- DawCompactCheckbox owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawCompactCheckbox>['style']);
    // @ts-expect-error -- DawEffectDisclosure owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawEffectDisclosure>['className']);
    // @ts-expect-error -- DawEffectDisclosure owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawEffectDisclosure>['style']);
    // @ts-expect-error -- DawEmptyState owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawEmptyState>['className']);
    // @ts-expect-error -- DawEmptyState owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawEmptyState>['style']);
    // @ts-expect-error -- DawGridHeaderCell owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawGridHeaderCell>['className']);
    // @ts-expect-error -- DawGridHeaderCell owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawGridHeaderCell>['style']);
    // @ts-expect-error -- DawHierarchyRow owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawHierarchyRow>['className']);
    // @ts-expect-error -- DawHierarchyRow owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawHierarchyRow>['style']);
    // @ts-expect-error -- DawMenuDisabledRow owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawMenuDisabledRow>['className']);
    // @ts-expect-error -- DawMenuDisabledRow owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawMenuDisabledRow>['style']);
    // @ts-expect-error -- DawMenuInlineEditor owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawMenuInlineEditor>['className']);
    // @ts-expect-error -- DawMenuInlineEditor owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawMenuInlineEditor>['style']);
    // @ts-expect-error -- DawMetricCluster owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawMetricCluster>['className']);
    // @ts-expect-error -- DawMetricCluster owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawMetricCluster>['style']);
    // @ts-expect-error -- DawMiniSectionHeader owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawMiniSectionHeader>['className']);
    // @ts-expect-error -- DawMiniSectionHeader owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawMiniSectionHeader>['style']);
    // @ts-expect-error -- DawPluginMetricStrip owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawPluginMetricStrip>['className']);
    // @ts-expect-error -- DawPluginMetricStrip owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawPluginMetricStrip>['style']);
    // @ts-expect-error -- DawPluginRail owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawPluginRail>['className']);
    // @ts-expect-error -- DawPluginRail owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawPluginRail>['style']);
    // @ts-expect-error -- DawPluginReadoutList owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawPluginReadoutList>['className']);
    // @ts-expect-error -- DawPluginReadoutList owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawPluginReadoutList>['style']);
    // @ts-expect-error -- DawTransportCluster owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DawTransportCluster>['className']);
    // @ts-expect-error -- DawTransportCluster owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DawTransportCluster>['style']);
    // @ts-expect-error -- DelayTaps owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DelayTaps>['className']);
    // @ts-expect-error -- DelayTaps owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DelayTaps>['style']);
    // @ts-expect-error -- DistortionCurve owns its classes.
    void ('p-4' satisfies ComponentProps<typeof DistortionCurve>['className']);
    // @ts-expect-error -- DistortionCurve owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof DistortionCurve>['style']);
    // @ts-expect-error -- EQCurve owns its classes.
    void ('p-4' satisfies ComponentProps<typeof EQCurve>['className']);
    // @ts-expect-error -- EQCurve owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof EQCurve>['style']);
    // @ts-expect-error -- Fader owns its classes.
    void ('p-4' satisfies ComponentProps<typeof Fader>['className']);
    // @ts-expect-error -- Fader owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof Fader>['style']);
    // @ts-expect-error -- FilterResponse owns its classes.
    void ('p-4' satisfies ComponentProps<typeof FilterResponse>['className']);
    // @ts-expect-error -- FilterResponse owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof FilterResponse>['style']);
    // @ts-expect-error -- MechanicalSwitch owns its classes.
    void ('p-4' satisfies ComponentProps<typeof MechanicalSwitch>['className']);
    // @ts-expect-error -- MechanicalSwitch owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof MechanicalSwitch>['style']);
    // @ts-expect-error -- MixerStripValue owns its classes.
    void ('p-4' satisfies ComponentProps<typeof MixerStripValue>['className']);
    // @ts-expect-error -- MixerStripValue owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof MixerStripValue>['style']);
    // @ts-expect-error -- OscillatorWaveform owns its classes.
    void ('p-4' satisfies ComponentProps<typeof OscillatorWaveform>['className']);
    // @ts-expect-error -- OscillatorWaveform owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof OscillatorWaveform>['style']);
    // @ts-expect-error -- ReverbDecay owns its classes.
    void ('p-4' satisfies ComponentProps<typeof ReverbDecay>['className']);
    // @ts-expect-error -- ReverbDecay owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof ReverbDecay>['style']);
    // @ts-expect-error -- Switch owns its classes.
    void ('p-4' satisfies ComponentProps<typeof Switch>['className']);
    // @ts-expect-error -- Switch owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof Switch>['style']);
    // @ts-expect-error -- TooltipContent owns its classes.
    void ('p-4' satisfies ComponentProps<typeof TooltipContent>['className']);
    // @ts-expect-error -- TooltipContent owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof TooltipContent>['style']);
    // @ts-expect-error -- ValueField owns its classes.
    void ('p-4' satisfies ComponentProps<typeof ValueField>['className']);
    // @ts-expect-error -- ValueField owns its inline style.
    void ({ color: 'red' } satisfies ComponentProps<typeof ValueField>['style']);
}

void exerciseStylingRefusals;

describe('closed components', () => {
    it('loads each component listed here as a function', () => {
        const components = [
            ADSREnvelope,
            BipolarSlider,
            CompressorCurve,
            DawBlockedState,
            DawCompactCheckbox,
            DawEffectDisclosure,
            DawEmptyState,
            DawGridHeaderCell,
            DawHierarchyRow,
            DawMenuDisabledRow,
            DawMenuInlineEditor,
            DawMetricCluster,
            DawMiniSectionHeader,
            DawPluginMetricStrip,
            DawPluginRail,
            DawPluginReadoutList,
            DawTransportCluster,
            DelayTaps,
            DistortionCurve,
            EQCurve,
            Fader,
            FilterResponse,
            MechanicalSwitch,
            MixerStripValue,
            OscillatorWaveform,
            ReverbDecay,
            Switch,
            TooltipContent,
            ValueField,
        ];

        for (const component of components) {
            expect(component).toBeTypeOf('function');
        }
    });
});

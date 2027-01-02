import { type ReactElement, useRef } from 'react';

import { Row, Stack } from '#/components/layout';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '#/components/ui/dialog';
import { Slider } from '#/components/ui/slider';

import { EFFECT_PRESETS, type AdjustmentLayer, type AdjustmentParameter } from '../../stores/adjustmentLayer';

import { getAdjustmentEffectLabel } from './adjustmentEffectTypes';

type AdjustmentLayerParamEditorProps = {
    layer: AdjustmentLayer;
    onClose: () => void;
    onSetParameter: (paramName: string, value: number) => void;
    onSetMix: (mix: number) => void;
};

type AdjustmentLayerParamSliderProps = {
    preset: AdjustmentParameter;
    current: AdjustmentParameter;
    onSetParameter: (paramName: string, value: number) => void;
};

function SliderLabelRow({ name, value }: { name: string; value: string }): ReactElement {
    return (
        <Row justify="between" className="mb-1 text-[11px]">
            <span className="font-medium">{name}</span>
            <span className="text-text-tertiary">{value}</span>
        </Row>
    );
}

function AdjustmentLayerParamSlider({
    preset,
    current,
    onSetParameter,
}: AdjustmentLayerParamSliderProps): ReactElement {
    return (
        <div>
            <SliderLabelRow name={preset.name} value={`${current.value.toFixed(2)}${preset.unit}`} />
            <Slider
                aria-label={preset.name}
                min={preset.min}
                max={preset.max}
                step={(preset.max - preset.min) / 200}
                value={[current.value]}
                onValueChange={(values: number[]) => {
                    const next = values[0];
                    if (typeof next === 'number') {
                        onSetParameter(preset.name, next);
                    }
                }}
            />
        </div>
    );
}

export const AdjustmentLayerParamEditor = ({
    layer,
    onClose,
    onSetParameter,
    onSetMix,
}: AdjustmentLayerParamEditorProps): ReactElement => {
    const presetParams = EFFECT_PRESETS[layer.effectType];
    const paramByName = new Map(layer.parameters.map((p) => [p.name, p]));
    const sheetRef = useRef<HTMLDivElement>(null);

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                ref={sheetRef}
                aria-modal="true"
                className="daw-sheet-focus w-[380px] overflow-y-auto sm:max-w-[380px]"
                // Opened on a slider, one arrow press would change the sound.
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    sheetRef.current?.focus();
                }}
            >
                <DialogHeader>
                    <DialogTitle className="pr-6 text-base text-text-name wrap-anywhere">{layer.name}</DialogTitle>
                    <DialogDescription className="text-xs">
                        {getAdjustmentEffectLabel(layer.effectType)}
                    </DialogDescription>
                </DialogHeader>

                <div>
                    <SliderLabelRow name="Mix" value={`${String(Math.round(layer.mix * 100))}%`} />
                    <Slider
                        aria-label="Mix"
                        min={0}
                        max={1}
                        step={0.01}
                        value={[layer.mix]}
                        onValueChange={(values: number[]) => {
                            const next = values[0];
                            if (typeof next === 'number') {
                                onSetMix(next);
                            }
                        }}
                    />
                </div>

                <Stack gap={2}>
                    {presetParams.map((preset) => {
                        const current = paramByName.get(preset.name) ?? preset;
                        return (
                            <AdjustmentLayerParamSlider
                                key={preset.name}
                                preset={preset}
                                current={current}
                                onSetParameter={onSetParameter}
                            />
                        );
                    })}
                </Stack>
            </DialogContent>
        </Dialog>
    );
};

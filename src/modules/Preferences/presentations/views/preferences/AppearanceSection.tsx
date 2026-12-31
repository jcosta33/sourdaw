import { type ReactElement, useState } from 'react';

import { Stack } from '#/components/layout';
import { Slider } from '#/components/ui/slider';

import { ThemeChoice } from '../../components/ThemeChoice';
import { PreferencesPage } from '../PreferencesPage';
import { SettingRow } from '../preferencesShared';

import { LayoutSection } from './LayoutSection';

import type { Preferences } from '../../../models/Preferences';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

const UI_SCALE_MIN = 50;
const UI_SCALE_MAX = 200;
const UI_SCALE_MARKS = [50, 100, 150, 200];

const UiScaleRow = ({ prefs, update }: SectionProps): ReactElement => {
    const [uiScaleDraft, setUiScaleDraft] = useState(prefs.uiScale * 100);
    const [draftUiScaleSource, setDraftUiScaleSource] = useState(prefs.uiScale);

    // A saved scale that changes from elsewhere replaces the draft.
    if (draftUiScaleSource !== prefs.uiScale) {
        setDraftUiScaleSource(prefs.uiScale);
        setUiScaleDraft(prefs.uiScale * 100);
    }

    return (
        <SettingRow label="UI Scale" caption="Size of the whole interface. It changes when you let go of the slider.">
            <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-2.5">
                <Slider
                    value={[uiScaleDraft]}
                    onValueChange={([value]) => {
                        if (value !== undefined) {
                            setUiScaleDraft(value);
                        }
                    }}
                    onValueCommit={([value]) => {
                        if (value !== undefined) {
                            update({ uiScale: value / 100 });
                        }
                    }}
                    min={UI_SCALE_MIN}
                    max={UI_SCALE_MAX}
                    step={5}
                    className="h-[26px]"
                    aria-label="UI Scale"
                />
                <span className="text-right text-xs text-text-primary tabular-nums">{Math.round(uiScaleDraft)}%</span>
                <div aria-hidden="true" className="relative h-4 text-caption leading-4 text-text-tertiary">
                    {UI_SCALE_MARKS.map((mark) => {
                        const share = (mark - UI_SCALE_MIN) / (UI_SCALE_MAX - UI_SCALE_MIN);
                        return (
                            <span
                                key={mark}
                                className="absolute -translate-x-1/2"
                                // The cap's middle travels from 8px inside one end to 8px inside the other.
                                style={{ left: `calc(8px + ${share} * (100% - 16px))` }}
                            >
                                {mark}
                            </span>
                        );
                    })}
                </div>
            </div>
        </SettingRow>
    );
};

export const AppearanceSection = ({ prefs, update }: SectionProps): ReactElement => (
    <PreferencesPage title="Appearance">
        <Stack className="gap-[26px]">
            <ThemeChoice value={prefs.theme} onChange={(theme) => update({ theme })} />
            <UiScaleRow prefs={prefs} update={update} />
            <LayoutSection prefs={prefs} update={update} />
        </Stack>
    </PreferencesPage>
);

import { type ReactElement, useId } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { getEngineDiagnostics } from '#/modules/AudioEngine/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import {
    type Preferences,
    AUDIO_LATENCY_PROFILE_OPTIONS,
    DEFAULT_AUDIO_LATENCY_PROFILE,
    isAudioLatencyProfile,
} from '../../../models/Preferences';
import { AUDIO_PROCESSING_PROFILE_GUIDANCE } from '../../../useCases/audioProcessingProfileGuidance';
import { SettingGroup, SettingRow } from '../preferencesShared';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

const PROFILE_FACT = [
    'Low latency prioritizes response for live playing and recording.',
    'High capacity gives dense sessions more output headroom.',
    'Chrome chooses the actual device latency.',
    AUDIO_PROCESSING_PROFILE_GUIDANCE.reloadNotice,
].join(' ');

/** The processing profile's group on the Audio page. */
export const PerformanceSection = ({ prefs, update }: SectionProps): ReactElement | null => {
    const factId = useId();
    if (isDesktopRuntime()) {
        return null;
    }

    const selectedProfile = isAudioLatencyProfile(prefs.audioLatencyProfile)
        ? prefs.audioLatencyProfile
        : DEFAULT_AUDIO_LATENCY_PROFILE;

    // The engine reads the profile once, when it is built, so a different choice waits for a reload.
    const runningProfile = getEngineDiagnostics().context.latencyProfile;
    const isWaiting = runningProfile !== null && runningProfile !== selectedProfile;

    return (
        <SettingGroup>
            <SettingRow
                label={AUDIO_PROCESSING_PROFILE_GUIDANCE.field}
                info={{ id: factId, text: PROFILE_FACT }}
                caption={
                    <>
                        {isWaiting ? (
                            <p role="status" className="text-state-warning">
                                Waits for a reload of Sourdaw.
                            </p>
                        ) : null}
                        <p>
                            The browser controls hardware buffer size and sample rate directly, so only the latency
                            hint and browser-supported output selection are offered here.
                        </p>
                    </>
                }
            >
                <div className="min-w-0 flex-1">
                    <DawSegmentGroup
                        label="Audio processing profile"
                        aria-describedby={factId}
                        options={AUDIO_LATENCY_PROFILE_OPTIONS}
                        value={selectedProfile}
                        onChange={(audioLatencyProfile) => update({ audioLatencyProfile })}
                    />
                </div>
            </SettingRow>
        </SettingGroup>
    );
};

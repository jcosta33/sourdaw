import { logger } from '#/infra/logger/appLogger';
import {
    forgetRetiredPluginInstances,
    readExternalPluginStatesBeforeEngineRetire,
} from '#/modules/PluginHost/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultNativeAudioSettingsState,
    type NativeAudioSettings,
} from '../../models/NativeAudioDeviceSettings';
import { getNativeAudioBufferStatus } from '../../repositories/engineLifecycle/getNativeAudioBufferStatus';
import { getNativeAudioDeviceStatus } from '../../repositories/engineLifecycle/getNativeAudioDeviceStatus';
import { readNativeAudioSettings } from '../../repositories/readNativeAudioSettings';
import { writeNativeAudioSettings } from '../../repositories/writeNativeAudioSettings';
import { nativeAudioSettingsStore } from '../../stores/nativeAudioSettingsStore';

type ReconfigureOutcome =
    | 'applied'
    | 'unchanged'
    | 'refused-while-recording'
    | 'invalid-device-id'
    | 'invalid-buffer-size'
    | 'invalid-sample-rate';

type ReconfigureResultBase = {
    readonly outcome: ReconfigureOutcome;
    readonly retiredInstanceIds: readonly string[];
};

export type NativeSettingUpdateOutcome<TOutcome extends ReconfigureOutcome> =
    | { readonly ok: true; readonly outcome: Extract<TOutcome, 'applied' | 'unchanged'> }
    | {
          readonly ok: false;
          readonly outcome: Exclude<TOutcome, 'applied' | 'unchanged'> | 'error';
      };

const RECORDING_REFUSAL_MESSAGE = 'Cannot change audio settings while recording is active. Stop recording first.';

const INVALID_OUTCOME_MESSAGES: Record<
    'invalid-device-id' | 'invalid-buffer-size' | 'invalid-sample-rate',
    string
> = {
    'invalid-device-id': 'The selected audio device is invalid.',
    'invalid-buffer-size': 'The selected buffer size is not supported by the audio device.',
    'invalid-sample-rate': 'The selected sample rate is not supported by the audio device.',
};

function recordFailure(message: string, level: 'warning' | 'error'): void {
    const latest = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
    nativeAudioSettingsStore.set({
        ...latest,
        reconfiguring: false,
        lastError: message,
    });
    notifyUser(message, level);
}

/**
 * Execute a native audio reconfiguration command with pre-retire external plugin
 * state capture, outcome checking, client-local persistence, and status refresh.
 */
export async function reconfigureNativeAudioSetting<TResult extends ReconfigureResultBase>({
    applyCommand,
    mergeSavedSettings,
}: {
    applyCommand: () => Promise<TResult>;
    mergeSavedSettings: (previous: NativeAudioSettings) => NativeAudioSettings;
}): Promise<NativeSettingUpdateOutcome<TResult['outcome']>> {
    const initial = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
    nativeAudioSettingsStore.set({ ...initial, reconfiguring: true, lastError: null });

    try {
        const liveStates = await readExternalPluginStatesBeforeEngineRetire();
        const result = await applyCommand();

        if (result.outcome === 'refused-while-recording') {
            recordFailure(RECORDING_REFUSAL_MESSAGE, 'warning');
            return {
                ok: false,
                outcome: result.outcome as Exclude<TResult['outcome'], 'applied' | 'unchanged'>,
            };
        }

        if (result.outcome !== 'applied' && result.outcome !== 'unchanged') {
            const message = INVALID_OUTCOME_MESSAGES[result.outcome];
            recordFailure(message, 'error');
            return {
                ok: false,
                outcome: result.outcome as Exclude<TResult['outcome'], 'applied' | 'unchanged'>,
            };
        }

        const currentSaved = nativeAudioSettingsStore.value?.savedSettings ?? readNativeAudioSettings();
        const nextSavedSettings = mergeSavedSettings(currentSaved);
        writeNativeAudioSettings(nextSavedSettings);

        if (result.retiredInstanceIds.length > 0) {
            liveStates.commit(result.retiredInstanceIds);
            forgetRetiredPluginInstances(result.retiredInstanceIds);
        }

        const [deviceStatus, bufferStatus] = await Promise.all([
            getNativeAudioDeviceStatus(),
            getNativeAudioBufferStatus(),
        ]);
        const latest = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
        nativeAudioSettingsStore.set({
            ...latest,
            deviceStatus,
            bufferStatus,
            savedSettings: nextSavedSettings,
            reconfiguring: false,
            lastError: null,
        });

        return {
            ok: true,
            outcome: result.outcome as Extract<TResult['outcome'], 'applied' | 'unchanged'>,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Failed to update native audio setting: ${message}`);
        recordFailure(message, 'error');
        return { ok: false, outcome: 'error' };
    }
}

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
import { queueOnNativeLiveGraphSession } from '../livePlayback/nativeLiveGraphSessionState';
import { teardownNativeSessionAfterReconfigure } from '../livePlayback/teardownNativeSessionAfterReconfigure';

import { enqueueNativeAudioSettingsOperation } from './enqueueNativeAudioSettingsOperation';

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

function commitRetiredPlugins(
    liveStates: Awaited<ReturnType<typeof readExternalPluginStatesBeforeEngineRetire>>,
    retiredInstanceIds: readonly string[]
): void {
    if (retiredInstanceIds.length > 0) {
        liveStates.commit(retiredInstanceIds);
        forgetRetiredPluginInstances(retiredInstanceIds);
    }
}

async function applySettingWithinLiveSession<TResult extends ReconfigureResultBase>(
    applyCommand: () => Promise<TResult>,
    mergeSavedSettings: (previous: NativeAudioSettings) => NativeAudioSettings
): Promise<NativeSettingUpdateOutcome<TResult['outcome']>> {
    const liveStates = await readExternalPluginStatesBeforeEngineRetire();
    const result = await applyCommand();

    if (result.outcome === 'refused-while-recording') {
        recordFailure(RECORDING_REFUSAL_MESSAGE, 'warning');
        return { ok: false, outcome: result.outcome as Exclude<TResult['outcome'], 'applied' | 'unchanged'> };
    }

    if (result.outcome !== 'applied' && result.outcome !== 'unchanged') {
        recordFailure(INVALID_OUTCOME_MESSAGES[result.outcome], 'error');
        return { ok: false, outcome: result.outcome as Exclude<TResult['outcome'], 'applied' | 'unchanged'> };
    }

    if (result.outcome === 'applied') {
        teardownNativeSessionAfterReconfigure(() => commitRetiredPlugins(liveStates, result.retiredInstanceIds));
    } else {
        commitRetiredPlugins(liveStates, result.retiredInstanceIds);
    }

    const currentSaved = nativeAudioSettingsStore.value?.savedSettings ?? readNativeAudioSettings();
    const nextSavedSettings = mergeSavedSettings(currentSaved);
    writeNativeAudioSettings(nextSavedSettings);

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

    return { ok: true, outcome: result.outcome as Extract<TResult['outcome'], 'applied' | 'unchanged'> };
}

/**
 * Execute a native audio reconfiguration command serialized across both settings
 * mutations and the live native graph session queue.
 */
export function reconfigureNativeAudioSetting<TResult extends ReconfigureResultBase>({
    applyCommand,
    mergeSavedSettings,
}: {
    applyCommand: () => Promise<TResult>;
    mergeSavedSettings: (previous: NativeAudioSettings) => NativeAudioSettings;
}): Promise<NativeSettingUpdateOutcome<TResult['outcome']>> {
    return enqueueNativeAudioSettingsOperation(async () => {
        const initial = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
        nativeAudioSettingsStore.set({ ...initial, reconfiguring: true, lastError: null });

        try {
            return await queueOnNativeLiveGraphSession(() =>
                applySettingWithinLiveSession(applyCommand, mergeSavedSettings)
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`Failed to update native audio setting: ${message}`);
            recordFailure(message, 'error');
            return { ok: false, outcome: 'error' };
        }
    });
}

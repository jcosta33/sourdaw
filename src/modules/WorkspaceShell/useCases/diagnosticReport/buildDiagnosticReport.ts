import { logger } from '#/infra/logger/appLogger';
import { getRecentErrorLogs } from '#/infra/logger/recentErrorLog';
import { trackStore, type Device } from '#/modules/Arrangement/stores';
import { engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import { getEngineDiagnostics, refreshEngineRtDiagnostics } from '#/modules/AudioEngine/useCases';
import {
    defaultExternalPluginActivationState,
    defaultPluginScanState,
    externalPluginActivationStore,
    pluginScanStore,
    type ExternalPluginActivationState,
    type PluginScanState,
} from '#/modules/PluginHost/stores';
import { preferencesStore } from '#/modules/Preferences/stores';

import { collectDesktopDiagnosticSnapshot } from '../../repositories/collectDesktopDiagnosticSnapshot';
import { countAudioDevicesByKind } from '../../repositories/countAudioDevicesByKind';
import {
    formatDiagnosticReport,
    type DiagnosticPluginInUse,
    type DiagnosticWebRuntimeInfo,
} from '../../services/formatDiagnosticReport';
import { safeStartPromptStore } from '../../stores/safeStartStore';

type ScannedPlugin = PluginScanState['scannedPlugins'][number];

function readNonEmptyString(target: object, key: string, fallback: string): string {
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function readWebRuntimeInfo(): DiagnosticWebRuntimeInfo {
    const nav: unknown = Reflect.get(globalThis, 'navigator');
    if (typeof nav !== 'object' || nav === null) {
        return { userAgent: 'unknown', platform: 'unknown', hardwareConcurrency: null };
    }
    const rawCores: unknown = Reflect.get(nav, 'hardwareConcurrency');
    const hardwareConcurrency = typeof rawCores === 'number' && Number.isFinite(rawCores) ? rawCores : null;
    return {
        userAgent: readNonEmptyString(nav, 'userAgent', 'unknown'),
        platform: readNonEmptyString(nav, 'platform', 'unknown'),
        hardwareConcurrency,
    };
}

function readFallbackCrashContext(): SourdawDiagnosticReportCrashContext {
    const prompt = safeStartPromptStore.value;
    if (prompt?.reason === 'crash') {
        return {
            crashedPreviously: true,
            projectOpen: prompt.projectOpen,
            loadingPlugins: prompt.loadingPlugins,
        };
    }
    return { crashedPreviously: false, loadingPlugins: [] };
}

function readWebAudioDiagnostics(): ReturnType<typeof getEngineDiagnostics> | null {
    try {
        return getEngineDiagnostics();
    } catch {
        return null;
    }
}

function findScannedPlugin(
    device: Device,
    scannedPlugins: readonly ScannedPlugin[]
): ScannedPlugin | undefined {
    if (device.externalPluginId !== undefined) {
        const byId = scannedPlugins.find((plugin) => plugin.id === device.externalPluginId);
        if (byId !== undefined) {
            return byId;
        }
    }
    if (device.externalPluginPortableId !== undefined) {
        return scannedPlugins.find(
            (plugin) => `${plugin.format}:${plugin.descriptor_id}` === device.externalPluginPortableId
        );
    }
    return undefined;
}

function formatFromPortableId(portableId: string | undefined): string | undefined {
    if (portableId === undefined) {
        return undefined;
    }
    const separator = portableId.indexOf(':');
    return separator > 0 ? portableId.slice(0, separator) : undefined;
}

function resolvePluginMetadata(
    device: Device,
    scanned: ScannedPlugin | undefined
): Pick<DiagnosticPluginInUse, 'name' | 'vendor' | 'format' | 'version' | 'pluginId'> {
    if (scanned !== undefined) {
        return {
            name: scanned.name,
            vendor: scanned.vendor,
            format: scanned.format,
            version: scanned.version,
            pluginId: device.externalPluginId ?? device.externalPluginPortableId ?? scanned.id,
        };
    }
    return {
        name: device.name,
        vendor: 'unknown',
        format: formatFromPortableId(device.externalPluginPortableId) ?? 'unknown',
        version: 'unknown',
        pluginId: device.externalPluginId ?? device.externalPluginPortableId ?? 'unknown',
    };
}

function toDiagnosticPluginInUse(
    device: Device,
    scanState: PluginScanState,
    activations: ExternalPluginActivationState
): DiagnosticPluginInUse | null {
    if (device.externalPluginId === undefined && device.externalPluginPortableId === undefined) {
        return null;
    }
    const metadata = resolvePluginMetadata(device, findScannedPlugin(device, scanState.scannedPlugins));
    const activation =
        device.externalInstanceId !== undefined ? activations.byInstanceId[device.externalInstanceId] : undefined;
    return {
        ...metadata,
        status: activation?.status ?? 'unknown',
        statusMessage: activation?.message,
    };
}

function collectPluginsInUse(scanState: PluginScanState): DiagnosticPluginInUse[] {
    const tracks = trackStore.value?.tracks ?? [];
    const activations = externalPluginActivationStore.value ?? defaultExternalPluginActivationState;
    const result: DiagnosticPluginInUse[] = [];

    for (const track of tracks) {
        for (const device of track.devices) {
            const entry = toDiagnosticPluginInUse(device, scanState, activations);
            if (entry !== null) {
                result.push(entry);
            }
        }
    }
    return result;
}

/**
 * Collect privacy-redacted runtime, crash, audio, plug-in, and log facts from
 * the desktop shell and renderer stores and format them into a plain-text report.
 */
export async function buildDiagnosticReport(): Promise<string> {
    const [shellSnapshot, audioDeviceCounts] = await Promise.all([
        collectDesktopDiagnosticSnapshot(),
        countAudioDevicesByKind(),
    ]);

    try {
        await refreshEngineRtDiagnostics();
    } catch (error) {
        logger.warn('Failed to refresh native engine diagnostics for diagnostic report:', error);
    }

    const rtState = engineRtDiagnosticsStore.value;
    const scanState = pluginScanStore.value ?? defaultPluginScanState;

    return formatDiagnosticReport({
        collectedAt: shellSnapshot?.collectedAt ?? new Date().toISOString(),
        shellSnapshot,
        webRuntime: readWebRuntimeInfo(),
        fallbackCrashContext: readFallbackCrashContext(),
        audioLatencyProfile: preferencesStore.value?.audioLatencyProfile ?? 'lowLatency',
        webAudioDiagnostics: readWebAudioDiagnostics(),
        audioDeviceCounts,
        nativeRtDiagnostics: rtState?.latest ?? null,
        nativeRtEvents: rtState?.events ?? [],
        pluginsInUse: collectPluginsInUse(scanState),
        quarantinedPlugins: scanState.quarantined,
        recentRendererErrors: getRecentErrorLogs(),
    });
}

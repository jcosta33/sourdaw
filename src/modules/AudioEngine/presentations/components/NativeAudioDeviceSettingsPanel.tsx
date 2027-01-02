import { type ReactElement, type ReactNode } from 'react';

import { RefreshCw } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';

import {
    deriveSupportedBufferSizes,
    formatBufferSizeLabel,
    formatSampleRateKhz,
    type NativeAudioBufferStatus,
    type NativeAudioDeviceDescriptor,
    type NativeAudioDeviceStatus,
    type NativeAudioSettingsState,
    type NativeOutputDeviceFallbackNotice,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';

type NativeAudioDeviceSettingsPanelProps = {
    readonly state: NativeAudioSettingsState;
    readonly onRefresh: () => void;
    readonly onSelectOutputDevice: (deviceId: string) => void;
    readonly onSelectInputDevice: (deviceId: string) => void;
    readonly onSelectBufferFrames: (rawFrames: string) => void;
    readonly onSelectSampleRate: (rawSampleRate: string) => void;
};

function findActiveOutputDescriptor(
    outputs: readonly NativeAudioDeviceDescriptor[],
    selectedOutputId: string,
    grantedOutputId: string | null
): NativeAudioDeviceDescriptor | undefined {
    if (selectedOutputId !== '') {
        const selected = outputs.find((device) => device.id === selectedOutputId);
        if (selected) {
            return selected;
        }
    }
    if (grantedOutputId !== null) {
        const granted = outputs.find((device) => device.id === grantedOutputId);
        if (granted) {
            return granted;
        }
    }
    return outputs.find((device) => device.isDefault) ?? outputs[0];
}

function resolveBufferRange(
    activeOutput: NativeAudioDeviceDescriptor | undefined,
    bufferStatus: NativeAudioBufferStatus | null
): { min: number | null; max: number | null; step: number | null } {
    if (
        activeOutput &&
        activeOutput.supportedMinBufferFrames !== null &&
        activeOutput.supportedMaxBufferFrames !== null
    ) {
        return {
            min: activeOutput.supportedMinBufferFrames,
            max: activeOutput.supportedMaxBufferFrames,
            step: activeOutput.supportedStepBufferFrames,
        };
    }
    if (bufferStatus !== null) {
        return {
            min: bufferStatus.supportedMinBufferFrames,
            max: bufferStatus.supportedMaxBufferFrames,
            step: bufferStatus.supportedStepBufferFrames,
        };
    }
    return { min: null, max: null, step: null };
}

function resolveSupportedSampleRates(
    activeOutput: NativeAudioDeviceDescriptor | undefined,
    deviceStatus: NativeAudioDeviceStatus | null
): number[] {
    let rawRates: readonly number[] = deviceStatus?.supportedSampleRates ?? [];
    if (activeOutput && activeOutput.supportedSampleRates.length > 0) {
        rawRates = activeOutput.supportedSampleRates;
    }
    const unique = new Set<number>();
    for (const rate of rawRates) {
        if (Number.isFinite(rate) && rate > 0) {
            unique.add(rate);
        }
    }
    return Array.from(unique).sort((a, b) => a - b);
}

function resolveEffectiveSampleRateHz(state: NativeAudioSettingsState): number | null {
    if (state.deviceStatus?.grantedSampleRate !== null && state.deviceStatus?.grantedSampleRate !== undefined) {
        return state.deviceStatus.grantedSampleRate;
    }
    if (state.bufferStatus !== null && state.bufferStatus.sampleRate > 0) {
        return Math.round(state.bufferStatus.sampleRate);
    }
    return state.deviceStatus?.requestedSampleRate ?? state.savedSettings.sampleRate;
}

function DeviceSelectOptions({
    devices,
    selectedId,
    requestedDevice,
    savedDevice,
    detecting,
}: {
    devices: readonly NativeAudioDeviceDescriptor[];
    selectedId: string;
    requestedDevice: NativeRequestedAudioDevice | null;
    savedDevice: NativeRequestedAudioDevice | null;
    detecting: boolean;
}): ReactElement {
    if (detecting) {
        return <option value={selectedId}>Detecting devices...</option>;
    }
    const hasSelected = selectedId !== '' && devices.some((device) => device.id === selectedId);
    const unavailableLabel = requestedDevice?.name ?? savedDevice?.name ?? selectedId;

    return (
        <>
            <option value="">System default</option>
            {devices.map((device) => (
                <option key={device.id} value={device.id}>
                    {device.isDefault ? `${device.name} (Default)` : device.name}
                </option>
            ))}
            {selectedId !== '' && !hasSelected ? (
                <option value={selectedId}>{`${unavailableLabel} (Unavailable)`}</option>
            ) : null}
        </>
    );
}

function formatOutputFallbackCaption(notice: NativeOutputDeviceFallbackNotice): ReactElement {
    const requestedLabel = notice.requestedDeviceName ?? notice.requestedDeviceId;
    const reasonLabel = notice.reason === 'device-missing' ? 'was disconnected or missing' : 'refused to open';
    const grantedLabel = notice.grantedDeviceName ?? notice.grantedDeviceId ?? 'the system default device';
    const message = `Requested output \u201C${requestedLabel}\u201D ${reasonLabel}. Audio is playing on ${grantedLabel}. Select a device again to switch back.`;
    return (
        <p role="status" className="text-state-warning">
            {message}
        </p>
    );
}

function buildOutputCaption(deviceStatus: NativeAudioDeviceStatus | null, selectedOutputId: string): ReactNode {
    const notice = deviceStatus?.outputFallbackNotice ?? null;
    if (notice !== null) {
        return formatOutputFallbackCaption(notice);
    }

    const grantedName = deviceStatus?.grantedOutputDeviceName ?? null;
    if (grantedName === null) {
        return null;
    }
    if (selectedOutputId === '' || deviceStatus?.grantedOutputDeviceId !== selectedOutputId) {
        return `Active output: ${grantedName}`;
    }
    return null;
}

function buildInputCaption(deviceStatus: NativeAudioDeviceStatus | null): ReactNode {
    const warning = deviceStatus?.clockDriftWarning ?? null;
    if (warning === null) {
        return null;
    }
    return (
        <p role="status" className="text-state-warning">
            Using separate input and output devices may cause clock drift over long recordings.
            {warning.aggregateDeviceHint !== null ? ` ${warning.aggregateDeviceHint}` : null}
        </p>
    );
}

function formatGrantedBufferText(
    bufferStatus: NativeAudioBufferStatus | null,
    effectiveSampleRateHz: number | null
): string | null {
    const grantedFrames = bufferStatus?.grantedBufferFrames ?? null;
    if (grantedFrames === null) {
        return null;
    }
    const grantedLabel = formatBufferSizeLabel(grantedFrames, effectiveSampleRateHz);
    const requestedFrames = bufferStatus?.requestedBufferFrames ?? null;
    if (requestedFrames !== null && requestedFrames !== grantedFrames) {
        const requestedLabel = formatBufferSizeLabel(requestedFrames, effectiveSampleRateHz);
        return `Requested ${requestedLabel} · Granted ${grantedLabel}`;
    }
    return `Granted: ${grantedLabel}`;
}

function buildBufferCaption(
    bufferStatus: NativeAudioBufferStatus | null,
    supportedBufferSizes: readonly number[],
    effectiveSampleRateHz: number | null,
    detecting: boolean
): ReactNode {
    const grantedText = formatGrantedBufferText(bufferStatus, effectiveSampleRateHz);
    if (!detecting && supportedBufferSizes.length === 0) {
        if (grantedText !== null) {
            return `This audio device does not report selectable buffer sizes. ${grantedText}`;
        }
        return 'This audio device does not report selectable buffer sizes.';
    }
    return grantedText;
}

function formatGrantedSampleRateText(deviceStatus: NativeAudioDeviceStatus | null): string | null {
    const grantedRate = deviceStatus?.grantedSampleRate ?? null;
    if (grantedRate === null) {
        return null;
    }
    const requestedRate = deviceStatus?.requestedSampleRate ?? null;
    if (requestedRate !== null && requestedRate !== grantedRate) {
        return `Requested ${formatSampleRateKhz(requestedRate)} · Granted ${formatSampleRateKhz(grantedRate)}`;
    }
    return `Granted: ${formatSampleRateKhz(grantedRate)}`;
}

function buildSampleRateCaption(
    deviceStatus: NativeAudioDeviceStatus | null,
    supportedSampleRates: readonly number[],
    detecting: boolean
): ReactNode {
    const grantedText = formatGrantedSampleRateText(deviceStatus);
    if (!detecting && supportedSampleRates.length === 0) {
        if (grantedText !== null) {
            return `This audio device does not report selectable sample rates. ${grantedText}`;
        }
        return 'This audio device does not report selectable sample rates.';
    }
    return grantedText;
}

function BufferSizeOptions({
    supportedBufferSizes,
    selectedValue,
    effectiveSampleRateHz,
}: {
    supportedBufferSizes: readonly number[];
    selectedValue: string;
    effectiveSampleRateHz: number | null;
}): ReactElement {
    const selectedNumber = selectedValue === '' ? null : Number(selectedValue);
    const hasSelectedOption = selectedNumber !== null && supportedBufferSizes.includes(selectedNumber);

    return (
        <>
            <option value="">Device default</option>
            {supportedBufferSizes.map((frames) => (
                <option key={frames} value={String(frames)}>
                    {formatBufferSizeLabel(frames, effectiveSampleRateHz)}
                </option>
            ))}
            {selectedNumber !== null && !hasSelectedOption ? (
                <option value={selectedValue}>
                    {`${formatBufferSizeLabel(selectedNumber, effectiveSampleRateHz)} (Unsupported)`}
                </option>
            ) : null}
        </>
    );
}

function SampleRateOptions({
    supportedSampleRates,
    selectedValue,
}: {
    supportedSampleRates: readonly number[];
    selectedValue: string;
}): ReactElement {
    const selectedNumber = selectedValue === '' ? null : Number(selectedValue);
    const hasSelectedOption = selectedNumber !== null && supportedSampleRates.includes(selectedNumber);

    return (
        <>
            <option value="">Device default</option>
            {supportedSampleRates.map((rate) => (
                <option key={rate} value={String(rate)}>
                    {formatSampleRateKhz(rate)}
                </option>
            ))}
            {selectedNumber !== null && !hasSelectedOption ? (
                <option value={selectedValue}>{`${formatSampleRateKhz(selectedNumber)} (Unsupported)`}</option>
            ) : null}
        </>
    );
}

function OutputAndInputRows({
    inventory,
    deviceStatus,
    savedSettings,
    selectedOutputId,
    selectedInputId,
    detecting,
    loading,
    reconfiguring,
    onRefresh,
    onSelectOutputDevice,
    onSelectInputDevice,
}: {
    inventory: NativeAudioSettingsState['inventory'];
    deviceStatus: NativeAudioDeviceStatus | null;
    savedSettings: NativeAudioSettingsState['savedSettings'];
    selectedOutputId: string;
    selectedInputId: string;
    detecting: boolean;
    loading: boolean;
    reconfiguring: boolean;
    onRefresh: () => void;
    onSelectOutputDevice: (deviceId: string) => void;
    onSelectInputDevice: (deviceId: string) => void;
}): ReactElement {
    const disabledDevices = detecting || reconfiguring;

    return (
        <>
            <DawSettingRow label="Output" caption={buildOutputCaption(deviceStatus, selectedOutputId)}>
                <DawCompactSelect
                    value={selectedOutputId}
                    onChange={(event) => onSelectOutputDevice(event.target.value)}
                    tone="inset"
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Audio output device"
                    disabled={disabledDevices}
                >
                    <DeviceSelectOptions
                        devices={inventory.outputs}
                        selectedId={selectedOutputId}
                        requestedDevice={deviceStatus?.requestedOutputDevice ?? null}
                        savedDevice={savedSettings.outputDevice}
                        detecting={detecting}
                    />
                </DawCompactSelect>
                <Button
                    variant="default"
                    size="icon-sm"
                    onClick={onRefresh}
                    aria-label="Refresh audio devices"
                    title="Re-enumerate audio devices"
                    disabled={loading || reconfiguring}
                >
                    <RefreshCw className="size-3.5" />
                </Button>
            </DawSettingRow>

            <DawSettingRow label="Input" caption={buildInputCaption(deviceStatus)}>
                <DawCompactSelect
                    value={selectedInputId}
                    onChange={(event) => onSelectInputDevice(event.target.value)}
                    tone="inset"
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Audio input device"
                    disabled={disabledDevices}
                >
                    <DeviceSelectOptions
                        devices={inventory.inputs}
                        selectedId={selectedInputId}
                        requestedDevice={deviceStatus?.requestedInputDevice ?? null}
                        savedDevice={savedSettings.inputDevice}
                        detecting={detecting}
                    />
                </DawCompactSelect>
            </DawSettingRow>
        </>
    );
}

function BufferAndSampleRateRows({
    bufferStatus,
    deviceStatus,
    supportedBufferSizes,
    supportedSampleRates,
    selectedBufferValue,
    selectedSampleRateValue,
    effectiveSampleRateHz,
    detecting,
    reconfiguring,
    onSelectBufferFrames,
    onSelectSampleRate,
}: {
    bufferStatus: NativeAudioBufferStatus | null;
    deviceStatus: NativeAudioDeviceStatus | null;
    supportedBufferSizes: readonly number[];
    supportedSampleRates: readonly number[];
    selectedBufferValue: string;
    selectedSampleRateValue: string;
    effectiveSampleRateHz: number | null;
    detecting: boolean;
    reconfiguring: boolean;
    onSelectBufferFrames: (rawFrames: string) => void;
    onSelectSampleRate: (rawSampleRate: string) => void;
}): ReactElement {
    const disabledControls = detecting || reconfiguring;

    return (
        <>
            <DawSettingRow
                label="Buffer size"
                caption={buildBufferCaption(bufferStatus, supportedBufferSizes, effectiveSampleRateHz, detecting)}
            >
                <DawCompactSelect
                    value={selectedBufferValue}
                    onChange={(event) => onSelectBufferFrames(event.target.value)}
                    tone="inset"
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Buffer size"
                    disabled={disabledControls || supportedBufferSizes.length === 0}
                >
                    <BufferSizeOptions
                        supportedBufferSizes={supportedBufferSizes}
                        selectedValue={selectedBufferValue}
                        effectiveSampleRateHz={effectiveSampleRateHz}
                    />
                </DawCompactSelect>
            </DawSettingRow>

            <DawSettingRow
                label="Sample rate"
                caption={buildSampleRateCaption(deviceStatus, supportedSampleRates, detecting)}
            >
                <DawCompactSelect
                    value={selectedSampleRateValue}
                    onChange={(event) => onSelectSampleRate(event.target.value)}
                    tone="inset"
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Sample rate"
                    disabled={disabledControls || supportedSampleRates.length === 0}
                >
                    <SampleRateOptions
                        supportedSampleRates={supportedSampleRates}
                        selectedValue={selectedSampleRateValue}
                    />
                </DawCompactSelect>
            </DawSettingRow>
        </>
    );
}

function resolveSelectedOutputId(
    deviceStatus: NativeAudioDeviceStatus | null,
    savedSettings: NativeAudioSettingsState['savedSettings']
): string {
    const fallbackNotice = deviceStatus?.outputFallbackNotice ?? null;
    if (fallbackNotice !== null) {
        return deviceStatus?.grantedOutputDeviceId ?? fallbackNotice.grantedDeviceId ?? '';
    }
    return deviceStatus?.requestedOutputDevice?.id ?? savedSettings.outputDevice?.id ?? '';
}

function formatOptionalInt(value: number | null): string {
    return value !== null ? String(value) : '';
}

function resolvePanelSelections(state: NativeAudioSettingsState) {
    const { deviceStatus, bufferStatus, savedSettings } = state;
    const selectedOutputId = resolveSelectedOutputId(deviceStatus, savedSettings);
    const selectedInputId = deviceStatus?.requestedInputDevice?.id ?? savedSettings.inputDevice?.id ?? '';
    const activeBufferFrames = bufferStatus?.requestedBufferFrames ?? savedSettings.bufferFrames;
    const activeSampleRate = deviceStatus?.requestedSampleRate ?? savedSettings.sampleRate;

    return {
        selectedOutputId,
        selectedInputId,
        selectedBufferValue: formatOptionalInt(activeBufferFrames),
        selectedSampleRateValue: formatOptionalInt(activeSampleRate),
    };
}

function derivePanelViewModel(state: NativeAudioSettingsState) {
    const { inventory, deviceStatus, bufferStatus, savedSettings, loading } = state;
    const selections = resolvePanelSelections(state);
    const detecting =
        loading && inventory.outputs.length === 0 && inventory.inputs.length === 0 && deviceStatus === null;
    const activeOutput = findActiveOutputDescriptor(
        inventory.outputs,
        selections.selectedOutputId,
        deviceStatus?.grantedOutputDeviceId ?? null
    );
    const bufferRange = resolveBufferRange(activeOutput, bufferStatus);
    const supportedBufferSizes = deriveSupportedBufferSizes(bufferRange, [
        bufferStatus?.requestedBufferFrames,
        bufferStatus?.grantedBufferFrames,
        savedSettings.bufferFrames,
    ]);

    return {
        ...selections,
        detecting,
        supportedBufferSizes,
        supportedSampleRates: resolveSupportedSampleRates(activeOutput, deviceStatus),
        effectiveSampleRateHz: resolveEffectiveSampleRateHz(state),
    };
}

/** Pure presentation panel for native desktop audio device, buffer size, and sample rate controls. */
export const NativeAudioDeviceSettingsPanel = ({
    state,
    onRefresh,
    onSelectOutputDevice,
    onSelectInputDevice,
    onSelectBufferFrames,
    onSelectSampleRate,
}: NativeAudioDeviceSettingsPanelProps): ReactElement => {
    const { inventory, deviceStatus, bufferStatus, savedSettings, loading, reconfiguring, lastError } = state;
    const viewModel = derivePanelViewModel(state);

    return (
        <DawSettingGroup>
            <OutputAndInputRows
                inventory={inventory}
                deviceStatus={deviceStatus}
                savedSettings={savedSettings}
                selectedOutputId={viewModel.selectedOutputId}
                selectedInputId={viewModel.selectedInputId}
                detecting={viewModel.detecting}
                loading={loading}
                reconfiguring={reconfiguring}
                onRefresh={onRefresh}
                onSelectOutputDevice={onSelectOutputDevice}
                onSelectInputDevice={onSelectInputDevice}
            />

            <BufferAndSampleRateRows
                bufferStatus={bufferStatus}
                deviceStatus={deviceStatus}
                supportedBufferSizes={viewModel.supportedBufferSizes}
                supportedSampleRates={viewModel.supportedSampleRates}
                selectedBufferValue={viewModel.selectedBufferValue}
                selectedSampleRateValue={viewModel.selectedSampleRateValue}
                effectiveSampleRateHz={viewModel.effectiveSampleRateHz}
                detecting={viewModel.detecting}
                reconfiguring={reconfiguring}
                onSelectBufferFrames={onSelectBufferFrames}
                onSelectSampleRate={onSelectSampleRate}
            />

            {lastError !== null ? (
                <p role="alert" className="text-caption leading-[15px] text-state-danger">
                    {lastError}
                </p>
            ) : null}
        </DawSettingGroup>
    );
};

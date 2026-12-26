import { getAgentBuiltinDeviceFactoryManifest, getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { getAgentBuiltinDeviceRuntimeManifest } from '#/modules/AudioEngine/useCases';
import { getAgentDeviceFactoryManifest } from '#/modules/PluginHost/useCases';

import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT } from '../models/DeviceManifestPageLimits';
import { failureReceipt } from '../services/applicationToolReceiptBudget';
import { type ToolCallResult } from '../transformers/toolCallParser';

import {
    AGENT_CATALOG_CURSOR_MAX_LENGTH,
    AGENT_CATALOG_CURSOR_PATTERN,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
} from './agentToolCatalog';

const CATALOG_CURSOR_PATTERN = new RegExp(AGENT_CATALOG_CURSOR_PATTERN, 'u');
const DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING =
    'External plugin metadata can be inferred; opaque plugin state is not exposed or patched.';
const DEVICE_MANIFEST_PAGE_TRUNCATED_WARNING =
    'Manifest page is truncated; continue with the same type, version and cursor.';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One built-in or scanned-external factory entry, merged the same way for a full or a paged read. */
function buildDeviceManifestEntries(types: readonly string[]) {
    const external = getAgentDeviceFactoryManifest(types);
    const descriptors = getAgentBuiltinDeviceFactoryManifest(types);
    const runtimeByType = new Map(
        getAgentBuiltinDeviceRuntimeManifest(descriptors.map((descriptor) => descriptor.type)).map((runtime) => [
            runtime.type,
            runtime,
        ])
    );
    const builtins = descriptors.map((descriptor) => {
        const runtime = runtimeByType.get(descriptor.type);
        const runtimeVersion = runtime?.runtimeVersion ?? 'runtime-v1:unavailable';
        const compositeVersion = `builtin-factory-v2:${descriptor.descriptorVersion}:${descriptor.characterVersion}:${descriptor.presetVersion}:${runtimeVersion}`;
        let runtimeDetails: { live: unknown; offline: unknown } | { availability: 'unavailable'; reason: string } = {
            availability: 'unavailable',
            reason: 'No exact AudioEngine factory claims this descriptor type in the current runtime.',
        };
        if (runtime !== undefined) {
            runtimeDetails = { live: runtime.live, offline: runtime.offline };
        }
        return {
            ...descriptor,
            capabilities: {
                domain: descriptor.capabilities,
                runtime: runtime?.capabilities ?? {
                    availability: 'unavailable' as const,
                    reason: 'No exact AudioEngine factory claims this descriptor type in the current runtime.',
                },
            },
            version: compositeVersion,
            versions: {
                descriptor: descriptor.descriptorVersion,
                character: descriptor.characterVersion,
                preset: descriptor.presetVersion,
                runtime: runtimeVersion,
                composite: compositeVersion,
            },
            runtime: runtimeDetails,
        };
    });
    return [...builtins, ...external.devices];
}

type DeviceManifestPageArguments = { cursor?: string; index?: true; limit?: number };

function isValidManifestCursor(cursor: unknown): cursor is string {
    return (
        typeof cursor === 'string' &&
        cursor.length > 0 &&
        cursor.length <= AGENT_CATALOG_CURSOR_MAX_LENGTH &&
        CATALOG_CURSOR_PATTERN.test(cursor)
    );
}

function isValidManifestLimit(limit: unknown): limit is number {
    return (
        typeof limit === 'number' &&
        Number.isInteger(limit) &&
        limit >= 1 &&
        limit <= DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT
    );
}

function hasOnlyManifestPageKeys(pageValue: Record<string, unknown>): boolean {
    return Object.keys(pageValue).every((key) => key === 'cursor' || key === 'index' || key === 'limit');
}

function buildManifestPageArguments(pageValue: Record<string, unknown>): DeviceManifestPageArguments {
    const page: DeviceManifestPageArguments = {};
    if (typeof pageValue.cursor === 'string') {
        page.cursor = pageValue.cursor;
    }
    if (pageValue.index === true) {
        page.index = true;
    }
    if (typeof pageValue.limit === 'number') {
        page.limit = pageValue.limit;
    }
    return page;
}

function hasValidManifestPageFields(pageValue: Record<string, unknown>): boolean {
    if (pageValue.cursor !== undefined && !isValidManifestCursor(pageValue.cursor)) {
        return false;
    }
    if (pageValue.limit !== undefined && !isValidManifestLimit(pageValue.limit)) {
        return false;
    }
    if (pageValue.index !== undefined && pageValue.index !== true) {
        return false;
    }
    return !(pageValue.index === true && (pageValue.cursor !== undefined || pageValue.limit !== undefined));
}

/** The strict `page` argument contract for one `device.factory-manifest.read` call. */
function parseDeviceManifestPageArgument(
    pageValue: unknown
): { status: 'absent' } | { status: 'valid'; page: DeviceManifestPageArguments } | { status: 'invalid' } {
    if (pageValue === undefined) {
        return { status: 'absent' };
    }
    if (!isRecord(pageValue) || !hasOnlyManifestPageKeys(pageValue) || !hasValidManifestPageFields(pageValue)) {
        return { status: 'invalid' };
    }
    return { status: 'valid', page: buildManifestPageArguments(pageValue) };
}

/** Binds a `parameters` page to the exact device type and version it was cut from. */
type DeviceManifestParameterCursor = { schemaVersion: 1; type: string; version: string; offset: number };

function encodeDeviceManifestParameterCursor(cursor: DeviceManifestParameterCursor): string {
    const bytes = new TextEncoder().encode(JSON.stringify(cursor));
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function isDeviceManifestParameterCursor(value: unknown): value is DeviceManifestParameterCursor {
    if (!isRecord(value) || Object.keys(value).length !== 4) {
        return false;
    }
    return (
        value.schemaVersion === 1 &&
        typeof value.type === 'string' &&
        typeof value.version === 'string' &&
        typeof value.offset === 'number' &&
        Number.isSafeInteger(value.offset) &&
        value.offset >= 0
    );
}

function decodeDeviceManifestParameterCursor(cursor: string): DeviceManifestParameterCursor | null {
    try {
        const base64 = cursor.replaceAll('-', '+').replaceAll('_', '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (!isDeviceManifestParameterCursor(value)) {
            return null;
        }
        return { schemaVersion: 1, type: value.type, version: value.version, offset: value.offset };
    } catch {
        return null;
    }
}

function deviceManifestFailure(input: { callId: string; turn: number; safeMessage: string }): ApplicationToolReceipt {
    return failureReceipt({
        callId: input.callId,
        toolName: AGENT_DEVICE_MANIFEST_TOOL_NAME,
        turn: input.turn,
        code: 'invalid-tool-arguments',
        safeMessage: input.safeMessage,
        retryable: true,
    });
}

function deviceManifestSuccess(input: {
    callId: string;
    turn: number;
    data: unknown;
    summary: string;
    warnings: string[];
}): ApplicationToolReceipt {
    return {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId: input.callId,
        toolName: AGENT_DEVICE_MANIFEST_TOOL_NAME,
        turn: input.turn,
        status: 'success',
        revision: null,
        data: input.data,
        summary: input.summary,
        warnings: input.warnings,
        error: null,
    };
}

function executeDeviceManifestParameterIndex(input: {
    type: string;
    callId: string;
    turn: number;
}): ApplicationToolReceipt {
    const entry = buildDeviceManifestEntries([input.type])[0];
    if (entry === undefined) {
        return deviceManifestSuccess({
            callId: input.callId,
            turn: input.turn,
            data: {
                schema: 'sourdaw.agent-device-factory-manifest',
                schemaVersion: 1,
                devices: [],
            },
            summary: `Index of 0 parameter(s) for ${input.type}`,
            warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
        });
    }
    const parameterIndex = entry.parameters.map((parameter) => ({ id: parameter.id, name: parameter.name }));
    return deviceManifestSuccess({
        callId: input.callId,
        turn: input.turn,
        data: {
            schema: 'sourdaw.agent-device-factory-manifest',
            schemaVersion: 1,
            devices: [
                {
                    type: entry.type,
                    name: entry.name,
                    version: entry.version,
                    parameterCount: parameterIndex.length,
                    parameterIndex,
                },
            ],
        },
        summary: `Index of ${String(parameterIndex.length)} parameter(s) for ${input.type}`,
        warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
    });
}

function executeDeviceManifestParameterSelection(input: {
    type: string;
    parameterIds: readonly string[];
    callId: string;
    turn: number;
}): ApplicationToolReceipt {
    const entry = buildDeviceManifestEntries([input.type])[0];
    if (entry === undefined) {
        return deviceManifestSuccess({
            callId: input.callId,
            turn: input.turn,
            data: {
                schema: 'sourdaw.agent-device-factory-manifest',
                schemaVersion: 1,
                devices: [],
            },
            summary: `0 of 0 parameter(s) for ${input.type}`,
            warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
        });
    }
    const requestedIds = new Set(input.parameterIds);
    const selected = entry.parameters.filter((parameter) => requestedIds.has(parameter.id));
    if (selected.length !== input.parameterIds.length) {
        return deviceManifestFailure({
            callId: input.callId,
            turn: input.turn,
            safeMessage: 'device.factory-manifest.read parameterIds do not all name parameters of the requested type',
        });
    }
    return deviceManifestSuccess({
        callId: input.callId,
        turn: input.turn,
        data: {
            schema: 'sourdaw.agent-device-factory-manifest',
            schemaVersion: 1,
            devices: [{ ...entry, parameters: selected }],
        },
        summary: `${String(selected.length)} of ${String(entry.parameters.length)} parameter(s) for ${input.type}`,
        warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
    });
}

function executeDeviceManifestPage(input: {
    type: string;
    page: DeviceManifestPageArguments;
    callId: string;
    turn: number;
}): ApplicationToolReceipt {
    const { type, page, callId, turn } = input;
    if (page.index === true) {
        return executeDeviceManifestParameterIndex({ type, callId, turn });
    }
    const entry = buildDeviceManifestEntries([type])[0];
    const limit = page.limit ?? DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT;
    if (entry === undefined) {
        return deviceManifestSuccess({
            callId,
            turn,
            data: {
                schema: 'sourdaw.agent-device-factory-manifest',
                schemaVersion: 1,
                devices: [],
                page: { limit, offset: 0, total: 0 },
                nextCursor: null,
                truncated: false,
            },
            summary: '0 device factory manifest(s)',
            warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
        });
    }
    const totalParameters = entry.parameters.length;
    let offset = 0;
    if (page.cursor !== undefined) {
        const decoded = decodeDeviceManifestParameterCursor(page.cursor);
        if (decoded === null || decoded.type !== type || decoded.version !== entry.version) {
            return deviceManifestFailure({
                callId,
                turn,
                safeMessage: 'device.factory-manifest.read cursor does not match the requested type or version',
            });
        }
        if (decoded.offset > totalParameters) {
            return deviceManifestFailure({
                callId,
                turn,
                safeMessage: 'device.factory-manifest.read cursor is outside the requested parameter page',
            });
        }
        offset = decoded.offset;
    }
    const windowParameters = entry.parameters.slice(offset, offset + limit);
    const nextOffset = offset + windowParameters.length;
    const truncated = nextOffset < totalParameters;
    let nextCursor: string | null = null;
    const warnings: string[] = [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING];
    if (truncated) {
        nextCursor = encodeDeviceManifestParameterCursor({
            schemaVersion: 1,
            type,
            version: entry.version,
            offset: nextOffset,
        });
        warnings.push(DEVICE_MANIFEST_PAGE_TRUNCATED_WARNING);
    }
    return deviceManifestSuccess({
        callId,
        turn,
        data: {
            schema: 'sourdaw.agent-device-factory-manifest',
            schemaVersion: 1,
            devices: [{ ...entry, parameters: windowParameters }],
            page: { limit, offset, total: totalParameters },
            nextCursor,
            truncated,
        },
        summary: `${String(windowParameters.length)} of ${String(totalParameters)} parameter(s) for ${type}`,
        warnings,
    });
}

function executeDeviceCatalogue(callId: string, turn: number): ApplicationToolReceipt {
    const availableDeviceTypes = getPlatformPlugins().map((plugin) => ({ id: plugin.id, name: plugin.name }));
    return deviceManifestSuccess({
        callId,
        turn,
        data: {
            schema: 'sourdaw.agent-device-catalogue',
            schemaVersion: 1,
            availableDeviceTypes,
        },
        summary: `${String(availableDeviceTypes.length)} available device type(s)`,
        warnings: [],
    });
}

function readRequestedDeviceTypes(typeValues: unknown): string[] | null {
    if (!Array.isArray(typeValues) || typeValues.length === 0 || typeValues.length > 8) {
        return null;
    }
    const types: string[] = [];
    for (const type of typeValues) {
        if (typeof type !== 'string' || type.length === 0 || type.length > 256) {
            return null;
        }
        types.push(type);
    }
    return types;
}

function readRequestedParameterIds(parameterIdsValue: unknown): string[] | null {
    if (
        !Array.isArray(parameterIdsValue) ||
        parameterIdsValue.length === 0 ||
        parameterIdsValue.length > DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT
    ) {
        return null;
    }
    const parameterIds: string[] = [];
    for (const parameterId of parameterIdsValue) {
        if (
            typeof parameterId !== 'string' ||
            parameterId.length === 0 ||
            parameterId.length > 256 ||
            parameterIds.includes(parameterId)
        ) {
            return null;
        }
        parameterIds.push(parameterId);
    }
    return parameterIds;
}

function readManifestTypesForCall(args: Record<string, unknown>): string[] | null {
    const allowed = Object.keys(args).every((key) => key === 'types' || key === 'page' || key === 'parameterIds');
    if (!allowed) {
        return null;
    }
    return readRequestedDeviceTypes(args.types);
}

function readSingleTargetFailure(input: {
    types: readonly string[];
    pageValue: unknown;
    parameterIdsValue: unknown;
    callId: string;
    turn: number;
}): ApplicationToolReceipt | null {
    const { types, pageValue, parameterIdsValue, callId, turn } = input;
    if (pageValue !== undefined && types.length !== 1) {
        return deviceManifestFailure({
            callId,
            turn,
            safeMessage: 'device.factory-manifest.read page requires exactly one type',
        });
    }
    if (parameterIdsValue !== undefined && types.length !== 1) {
        return deviceManifestFailure({
            callId,
            turn,
            safeMessage: 'device.factory-manifest.read parameterIds require exactly one type',
        });
    }
    if (parameterIdsValue !== undefined && pageValue !== undefined) {
        return deviceManifestFailure({
            callId,
            turn,
            safeMessage: 'device.factory-manifest.read parameterIds cannot be combined with a page',
        });
    }
    return null;
}

export function executeDeviceManifest(call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt {
    if (Object.keys(call.arguments).length === 0) {
        return executeDeviceCatalogue(callId, turn);
    }
    const types = readManifestTypesForCall(call.arguments);
    if (types === null) {
        return deviceManifestFailure({
            callId,
            turn,
            safeMessage: 'device.factory-manifest.read requires one bounded type set',
        });
    }
    const { page: pageValue, parameterIds: parameterIdsValue } = call.arguments;
    const singleTargetFailure = readSingleTargetFailure({
        types,
        pageValue,
        parameterIdsValue,
        callId,
        turn,
    });
    if (singleTargetFailure !== null) {
        return singleTargetFailure;
    }
    const singleType = types[0];
    if (parameterIdsValue !== undefined && singleType !== undefined) {
        const parameterIds = readRequestedParameterIds(parameterIdsValue);
        if (parameterIds === null) {
            return deviceManifestFailure({
                callId,
                turn,
                safeMessage: 'device.factory-manifest.read parameterIds do not match the strict selection contract',
            });
        }
        return executeDeviceManifestParameterSelection({ type: singleType, parameterIds, callId, turn });
    }
    const pageArgument = parseDeviceManifestPageArgument(pageValue);
    if (pageArgument.status === 'invalid') {
        return deviceManifestFailure({
            callId,
            turn,
            safeMessage: 'device.factory-manifest.read page does not match the strict page contract',
        });
    }
    if (pageArgument.status === 'valid' && singleType !== undefined) {
        return executeDeviceManifestPage({ type: singleType, page: pageArgument.page, callId, turn });
    }
    const manifest = {
        schema: 'sourdaw.agent-device-factory-manifest',
        schemaVersion: 1,
        devices: buildDeviceManifestEntries(types),
    };
    return deviceManifestSuccess({
        callId,
        turn,
        data: manifest,
        summary: `${String(manifest.devices.length)} device factory manifest(s)`,
        warnings: [DEVICE_MANIFEST_EXTERNAL_PLUGIN_WARNING],
    });
}

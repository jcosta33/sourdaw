/**
 * Whether a native graph backend can answer from here — the availability half
 * of the native graph repository root.
 */

import { readNativeEngineIncarnation } from '../nativeEngineIncarnation';

import { isNativeGraphRuntime } from './isNativeGraphRuntime';
import { createDesktopNativeGraphTransport, type NativeGraphTransport } from './nativeGraphTransport';

export type NativeGraphAvailability =
    | Readonly<{
          available: true;
          transport: NativeGraphTransport;
          graphCapabilities?: Readonly<{ fractionalClipFadeIntervals: true }>;
          engineIncarnation?: string;
      }>
    | Readonly<{
          available: false;
          reason: string;
          /**
           * Whether a native engine was ever on the table here: a browser
           * build has none, so its absence is the platform, not a
           * degradation; a desktop build whose addon does not answer is a
           * degradation the caller should surface.
           */
          runtime: 'browser' | 'desktop';
      }>;

function buildAvailableResult(
    transport: NativeGraphTransport,
    engineIncarnation: string | undefined,
    fractionalFades: boolean
): NativeGraphAvailability {
    if (fractionalFades) {
        const capabilities = { fractionalClipFadeIntervals: true as const };
        if (engineIncarnation !== undefined) {
            return { available: true, transport, graphCapabilities: capabilities, engineIncarnation };
        }
        return { available: true, transport, graphCapabilities: capabilities };
    }
    if (engineIncarnation !== undefined) {
        return { available: true, transport, engineIncarnation };
    }
    return { available: true, transport };
}

/**
 * Two facts, both owned by this repository root: the desktop bridge exists
 * (browser builds have none), and the addon behind it answers the graph
 * command surface — proven by mapping an empty stateless batch, which builds
 * nothing, renders nothing and starts no engine. An addon that is missing,
 * stale, or refuses the probe answers `available: false` with the reason, so
 * the caller can degrade observably instead of exporting into an error.
 */
export async function probeNativeGraphTransport(): Promise<NativeGraphAvailability> {
    if (!isNativeGraphRuntime()) {
        return { available: false, reason: 'no desktop bridge (browser runtime)', runtime: 'browser' };
    }
    const transport = createDesktopNativeGraphTransport();
    let engineIncarnation: string | undefined;
    try {
        const correlation = { appRevision: 0, projectRevision: crypto.randomUUID() };
        const response = await transport.mapGraphBatch({
            prior: [],
            batch: { schemaVersion: 1, correlation, commands: [] },
            sampleRate: 48_000,
        });
        engineIncarnation = isRecord(response) ? readNativeEngineIncarnation(response.engineIncarnation) : undefined;
        if (isTrustedFractionalFadeCapability(response, correlation)) {
            return buildAvailableResult(transport, engineIncarnation, true);
        }
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { available: false, reason: `native graph commands unavailable: ${reason}`, runtime: 'desktop' };
    }
    return buildAvailableResult(transport, engineIncarnation, false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function hasExpectedCorrelation(
    response: Record<string, unknown>,
    correlation: Readonly<{ appRevision: number; projectRevision: string }>
): boolean {
    if (!isRecord(response.correlation)) {
        return false;
    }
    return (
        response.correlation.appRevision === correlation.appRevision &&
        response.correlation.projectRevision === correlation.projectRevision
    );
}

function isTrustedFractionalFadeCapability(
    response: unknown,
    correlation: Readonly<{ appRevision: number; projectRevision: string }>
): boolean {
    if (!isRecord(response) || response.acceptance !== 'accepted' || response.application !== 'applied') {
        return false;
    }
    if (!hasExpectedCorrelation(response, correlation)) {
        return false;
    }
    return isRecord(response.graphCapabilities) && response.graphCapabilities.fractionalClipFadeIntervals === true;
}

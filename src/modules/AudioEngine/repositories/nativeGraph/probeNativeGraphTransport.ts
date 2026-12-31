/**
 * Whether a native graph backend can answer from here — the availability half
 * of the repository root in `nativeGraphTransport.ts`.
 */

import { isNativeGraphRuntime } from './isNativeGraphRuntime';
import { createDesktopNativeGraphTransport, type NativeGraphTransport } from './nativeGraphTransport';

export type NativeGraphAvailability =
    | Readonly<{
          available: true;
          transport: NativeGraphTransport;
          graphCapabilities?: Readonly<{ fractionalClipFadeIntervals: true }>;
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
    try {
        const correlation = { appRevision: 0, projectRevision: crypto.randomUUID() };
        const response = await transport.mapGraphBatch({
            prior: [],
            batch: { schemaVersion: 1, correlation, commands: [] },
            sampleRate: 48_000,
        });
        if (isTrustedFractionalFadeCapability(response, correlation)) {
            return { available: true, transport, graphCapabilities: { fractionalClipFadeIntervals: true } };
        }
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { available: false, reason: `native graph commands unavailable: ${reason}`, runtime: 'desktop' };
    }
    return { available: true, transport };
}

function isTrustedFractionalFadeCapability(
    response: unknown,
    correlation: Readonly<{ appRevision: number; projectRevision: string }>
): boolean {
    if (typeof response !== 'object' || response === null) return false;
    if (!('acceptance' in response) || response.acceptance !== 'accepted') return false;
    if (!('application' in response) || response.application !== 'applied') return false;
    if (!('correlation' in response) || typeof response.correlation !== 'object' || response.correlation === null)
        return false;
    if (!('appRevision' in response.correlation) || response.correlation.appRevision !== correlation.appRevision)
        return false;
    if (
        !('projectRevision' in response.correlation) ||
        response.correlation.projectRevision !== correlation.projectRevision
    )
        return false;
    if (
        !('graphCapabilities' in response) ||
        typeof response.graphCapabilities !== 'object' ||
        response.graphCapabilities === null
    )
        return false;
    return (
        'fractionalClipFadeIntervals' in response.graphCapabilities &&
        response.graphCapabilities.fractionalClipFadeIntervals === true
    );
}

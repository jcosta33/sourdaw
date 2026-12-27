import { parsePortablePluginId } from './parsePortablePluginId';

/** A stored portable id, or undefined when the value is not one, so a malformed id costs only itself. */
export function readPortablePluginId(value: unknown): string | undefined {
    return typeof value === 'string' && parsePortablePluginId(value) ? value : undefined;
}

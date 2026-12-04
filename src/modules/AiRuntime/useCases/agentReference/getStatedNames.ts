import { type ToolCallResult } from '../../transformers/toolCallParser';

/** The name an object-creating or renaming call states in its arguments, as the request must state it. */
export function readStatedName(args: unknown): string[] {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        return [];
    }
    const name: unknown = Reflect.get(args, 'name');
    return typeof name === 'string' ? [name] : [];
}

/** The names the batch's calls give the objects they create or rename, each as the request must state it. */
export function getStatedNames(calls: readonly ToolCallResult[]): string[] {
    return calls.flatMap((call) => readStatedName(call.arguments));
}

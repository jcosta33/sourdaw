import { type ToolCallResult } from '../../transformers/toolCallParser';

/** The names the batch's calls give the objects they create or rename, each as the request must state it. */
export function getStatedNames(calls: readonly ToolCallResult[]): string[] {
    return calls.flatMap((call) => {
        const { name } = call.arguments;
        return typeof name === 'string' ? [name] : [];
    });
}

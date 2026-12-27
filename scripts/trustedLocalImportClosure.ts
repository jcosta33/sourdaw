import { localModuleDependencies } from './trustedGithubWriteBootstrap.ts';

/**
 * The static local-import closure of `entry`: every module reached by walking `./`-relative literal or
 * static-template imports from `entry` and, transitively, from each module it reaches, using the same
 * import scan the graph check uses. Type-only edges (`import type`, `export type ... from`) are
 * included deliberately: Node's type stripping erases them, so this closure is a superset of what the
 * command actually executes, but the very same union feeds the governance risk classification and must
 * not shrink — narrowing it to the executed graph would silently drop a changed script from
 * `native-security` classification. `readSource` supplies each module's source from the working tree,
 * so the walk crosses an undeclared intermediate instead of stopping at it. The walk refuses rather
 * than silently truncates when a reached module has no source. Computed dynamic specifiers
 * (`import(expr)`, `require(expr)`, `createRequire(...)(expr)`) are enforced separately by
 * `scripts/checkTrustedSnapshotClosure.ts` using TypeScript's real AST parser. The loader itself is
 * deliberately absent from a command's executed graph — no executed source may import it, which
 * `assertTrustedSourceGraph` refuses — so a command's declared set is exactly this closure plus the
 * loader's own static-import closure. Exported so the specs pinning each command's declared set to its
 * static closure can see over- and under-declaration, which the runtime check alone cannot: it only
 * proves the declared set is closed under imports.
 */
export function trustedLocalImportClosure(
    entry: string,
    readSource: (path: string) => string | undefined
): ReadonlySet<string> {
    const closure = new Set<string>();
    const pending = [entry];
    while (pending.length > 0) {
        const path = pending.pop();
        if (path === undefined || closure.has(path)) {
            continue;
        }
        closure.add(path);
        const source = readSource(path);
        if (source === undefined) {
            throw new Error(`local import closure cannot read ${path}, which ${entry} reaches`);
        }
        for (const dependency of localModuleDependencies(path, source)) {
            if (!closure.has(dependency)) {
                pending.push(dependency);
            }
        }
    }
    return closure;
}

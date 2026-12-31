/** A path below a native root folder, written with the separator the root itself uses. */
export function joinNativeSamplePath(rootPath: string, relativePath: string): string {
    const trimmedRootPath = rootPath.replace(/[\\/]+$/, '');
    const pathSeparator = rootPath.includes('\\') && !rootPath.includes('/') ? '\\' : '/';
    const normalizedRelativePath = relativePath.replace(/^[\\/]+/, '').replaceAll(/[\\/]+/g, pathSeparator);

    if (normalizedRelativePath.length === 0) {
        return trimmedRootPath;
    }
    return `${trimmedRootPath}${pathSeparator}${normalizedRelativePath}`;
}

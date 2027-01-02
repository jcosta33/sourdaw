import { registerHooks } from 'node:module';

const VITE_VIRTUAL_PREFIX = 'sourdaw-vite-virtual:///';
const VITE_ASSET_PREFIX = 'sourdaw-vite-asset:///';

function isViteAssetSpecifier(specifier) {
    return (
        specifier.includes('?raw') ||
        specifier.includes('?worker') ||
        specifier.includes('?url') ||
        specifier.includes('?sharedworker')
    );
}

registerHooks({
    resolve(specifier, _context, nextResolve) {
        if (specifier.startsWith('virtual:')) {
            return {
                url: `${VITE_VIRTUAL_PREFIX}${encodeURIComponent(specifier)}`,
                shortCircuit: true,
            };
        }
        if (isViteAssetSpecifier(specifier)) {
            return {
                url: `${VITE_ASSET_PREFIX}${encodeURIComponent(specifier)}`,
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, _context);
    },
    load(url, _context, nextLoad) {
        if (url.startsWith(VITE_VIRTUAL_PREFIX)) {
            const specifier = decodeURIComponent(url.slice(VITE_VIRTUAL_PREFIX.length));
            if (specifier === 'virtual:sourdaw-basic-pitch-model') {
                return {
                    format: 'module',
                    source: "export const modelUrl = '';\nexport default '';\n",
                    shortCircuit: true,
                };
            }
            return {
                format: 'module',
                source: "export default '';\n",
                shortCircuit: true,
            };
        }
        if (url.startsWith(VITE_ASSET_PREFIX)) {
            const specifier = decodeURIComponent(url.slice(VITE_ASSET_PREFIX.length));
            if (specifier.includes('?raw')) {
                return {
                    format: 'module',
                    source: "export default '';\n",
                    shortCircuit: true,
                };
            }
            return {
                format: 'module',
                source: `export default ${JSON.stringify(specifier)};\n`,
                shortCircuit: true,
            };
        }
        return nextLoad(url, _context);
    },
});

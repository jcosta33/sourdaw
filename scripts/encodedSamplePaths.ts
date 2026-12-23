import { createReadStream, statSync, type Stats } from 'node:fs';
import type { OutgoingHttpHeaders } from 'node:http';
import { extname, resolve, sep } from 'node:path';

import type { Connect, Plugin, ResolvedConfig } from 'vite';

const SAMPLES_PREFIX = '/samples/';

const MIME_TYPES: Record<string, string> = {
    '.wav': 'audio/wav',
    '.json': 'application/json',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.txt': 'text/plain; charset=utf-8',
    '.tsv': 'text/tab-separated-values; charset=utf-8',
};

function applyConfiguredHeaders(
    response: Parameters<Connect.NextHandleFunction>[1],
    headers?: OutgoingHttpHeaders
): void {
    if (!headers) {
        return;
    }
    for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) {
            response.setHeader(name, value);
        }
    }
}

function sendPlainText(
    response: Parameters<Connect.NextHandleFunction>[1],
    statusCode: number,
    message: string,
    headers?: OutgoingHttpHeaders
): void {
    applyConfiguredHeaders(response, headers);
    response.removeHeader('Content-Length');
    response.statusCode = statusCode;
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end(message);
}

function createSamplesMiddleware(samplesRoot: string, headers?: OutgoingHttpHeaders): Connect.NextHandleFunction {
    const resolvedRoot = resolve(samplesRoot);
    const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;

    return (request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            next();
            return;
        }

        const rawPath = request.url?.split('?')[0];
        if (!rawPath || !rawPath.startsWith(SAMPLES_PREFIX)) {
            next();
            return;
        }

        const encodedRelative = rawPath.slice(SAMPLES_PREFIX.length);
        let decodedRelative: string;
        try {
            decodedRelative = decodeURIComponent(encodedRelative);
        } catch {
            sendPlainText(response, 400, 'Bad request', headers);
            return;
        }

        if (decodedRelative.includes('\0')) {
            sendPlainText(response, 403, 'Forbidden', headers);
            return;
        }

        const candidate = resolve(resolvedRoot, decodedRelative);
        if (candidate !== resolvedRoot && !candidate.startsWith(rootPrefix)) {
            sendPlainText(response, 403, 'Forbidden', headers);
            return;
        }

        let stats: Stats | undefined;
        try {
            stats = statSync(candidate, { throwIfNoEntry: false });
        } catch {
            sendPlainText(response, 404, 'Not found', headers);
            return;
        }
        if (!stats?.isFile()) {
            sendPlainText(response, 404, 'Not found', headers);
            return;
        }

        const contentType = MIME_TYPES[extname(candidate).toLowerCase()] ?? 'application/octet-stream';
        applyConfiguredHeaders(response, headers);
        response.statusCode = 200;
        response.setHeader('Content-Type', contentType);
        response.setHeader('Content-Length', stats.size);

        if (request.method === 'HEAD') {
            response.end();
            return;
        }

        const stream = createReadStream(candidate);
        stream.on('error', () => {
            if (!response.headersSent) {
                sendPlainText(response, 404, 'Not found', headers);
                return;
            }
            response.destroy();
        });
        stream.pipe(response);
    };
}

export function encodedSamplePaths(): Plugin {
    let config: ResolvedConfig | undefined;

    return {
        name: 'sourdaw-encoded-sample-paths',
        apply: 'serve',
        configResolved(resolved) {
            config = resolved;
        },
        configureServer(server) {
            const activeConfig = config ?? server.config;
            const samplesRoot = resolve(activeConfig.publicDir, 'samples');
            server.middlewares.use(createSamplesMiddleware(samplesRoot, activeConfig.server.headers));
        },
        configurePreviewServer(server) {
            const activeConfig = config ?? server.config;
            const outDir = resolve(activeConfig.root, activeConfig.build.outDir);
            const samplesRoot = resolve(outDir, 'samples');
            server.middlewares.use(createSamplesMiddleware(samplesRoot, activeConfig.preview.headers));
        },
    };
}

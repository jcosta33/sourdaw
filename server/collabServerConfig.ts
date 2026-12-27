import { readFileSync } from 'node:fs';

export type TlsMaterial = { cert: Buffer; key: Buffer };

export type CollabServerConfig = {
    authToken: string;
    host: string;
    tls: TlsMaterial | null;
    port: number;
    heartbeatMs: number;
    maxPayloadBytes: number;
    maxBufferedBytes: number;
    maxConnections: number;
    maxSourceConnections: number;
    maxSessions: number;
    maxPeersPerSession: number;
    rateLimitPerSecond: number;
    rateLimitBytesPerSecond: number;
};

type IntegerEnvInput = { name: string; fallback: number; min: number; max: number };

function readIntegerEnv(input: IntegerEnvInput): number {
    const rawValue = process.env[input.name];
    if (rawValue === undefined) {
        return input.fallback;
    }

    const value = Number(rawValue);
    if (!Number.isInteger(value) || value < input.min || value > input.max) {
        console.error(`Invalid ${input.name}: expected an integer from ${input.min} to ${input.max}`);
        process.exit(1);
    }

    return value;
}

function readAuthToken(): string {
    const token = process.env.COLLAB_AUTH_TOKEN;
    if (token === undefined || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
        console.error('Invalid COLLAB_AUTH_TOKEN: expected 32-128 base64url characters');
        process.exit(1);
    }

    return token;
}

function readTlsMaterial(): TlsMaterial | null {
    const certPath = process.env.COLLAB_TLS_CERT?.trim();
    const keyPath = process.env.COLLAB_TLS_KEY?.trim();
    if (!certPath && !keyPath) {
        return null;
    }

    if (!certPath || !keyPath) {
        console.error('Invalid TLS configuration: COLLAB_TLS_CERT and COLLAB_TLS_KEY must both be set');
        process.exit(1);
        return null;
    }

    try {
        return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
    } catch {
        console.error('Invalid TLS configuration: COLLAB_TLS_CERT and COLLAB_TLS_KEY must name readable PEM files');
        process.exit(1);
        return null;
    }
}

function isLoopbackHost(host: string): boolean {
    if (host === 'localhost' || host === '::1' || host === '[::1]') {
        return true;
    }

    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * A relay carries the whole project document in cleartext frames. Reaching one
 * over a non-loopback address without TLS puts that document, and the auth
 * token the client sends as a subprotocol, on the wire for anyone on the path,
 * so the operator has to say which of the two they meant.
 */
function requireTransportSecurity(input: { host: string; tls: TlsMaterial | null }): void {
    if (input.tls !== null || isLoopbackHost(input.host) || process.env.COLLAB_ALLOW_CLEARTEXT === '1') {
        return;
    }

    console.error(
        `Refusing to serve cleartext on non-loopback COLLAB_HOST ${input.host}: ` +
            'set COLLAB_TLS_CERT and COLLAB_TLS_KEY to serve over TLS, ' +
            'or set COLLAB_ALLOW_CLEARTEXT=1 to accept an unencrypted bind'
    );
    process.exit(1);
}

export function readCollabServerConfig(): CollabServerConfig {
    const authToken = readAuthToken();
    const host = process.env.COLLAB_HOST?.trim() || '127.0.0.1';
    const tls = readTlsMaterial();
    requireTransportSecurity({ host, tls });

    const port = readIntegerEnv({ name: 'PORT', fallback: 8787, min: 1, max: 65_535 });
    const heartbeatMs = readIntegerEnv({ name: 'COLLAB_HEARTBEAT_MS', fallback: 30_000, min: 10, max: 300_000 });
    const maxPayloadBytes = readIntegerEnv({
        name: 'COLLAB_MAX_PAYLOAD_BYTES',
        fallback: 16 * 1024 * 1024,
        min: 1024,
        max: 64 * 1024 * 1024,
    });
    const maxBufferedBytes = readIntegerEnv({
        name: 'COLLAB_MAX_BUFFERED_BYTES',
        fallback: 32 * 1024 * 1024,
        min: 128,
        max: 256 * 1024 * 1024,
    });
    const maxConnections = readIntegerEnv({ name: 'COLLAB_MAX_CONNECTIONS', fallback: 1024, min: 1, max: 100_000 });
    const maxSourceConnections = readIntegerEnv({
        name: 'COLLAB_MAX_SOURCE_CONNECTIONS',
        fallback: 16,
        min: 1,
        max: 10_000,
    });
    const maxSessions = readIntegerEnv({ name: 'COLLAB_MAX_SESSIONS', fallback: 512, min: 1, max: 100_000 });
    const maxPeersPerSession = readIntegerEnv({
        name: 'COLLAB_MAX_PEERS_PER_SESSION',
        fallback: 32,
        min: 1,
        max: 10_000,
    });
    const rateLimitPerSecond = readIntegerEnv({
        name: 'COLLAB_RATE_LIMIT_PER_SECOND',
        fallback: 120,
        min: 1,
        max: 10_000,
    });
    const rateLimitBytesPerSecond = readIntegerEnv({
        name: 'COLLAB_RATE_LIMIT_BYTES_PER_SECOND',
        fallback: 32 * 1024 * 1024,
        min: 1,
        max: 256 * 1024 * 1024,
    });

    return {
        authToken,
        host,
        tls,
        port,
        heartbeatMs,
        maxPayloadBytes,
        maxBufferedBytes,
        maxConnections,
        maxSourceConnections,
        maxSessions,
        maxPeersPerSession,
        rateLimitPerSecond,
        rateLimitBytesPerSecond,
    };
}

import { createHash, timingSafeEqual } from 'crypto';
import { getAddress, isAddress } from 'ethers';
import { isArray, isPlainObject } from 'lodash';
import { AppException } from '../../common/app-exception';
import { AA_METHODS, RPC_CONFIG, getBundlerConfig } from '../../configs/bundler-common';

/**
 * Access gate for the public RPC endpoint.
 *
 * The bundler signs and pays for transactions, so the endpoint is closed by default:
 *
 * - BUNDLER_API_KEYS                comma separated shared secrets. Callers send one as
 *                                   `Authorization: Bearer <key>` or `x-api-key: <key>`.
 *                                   With no keys configured every request is rejected.
 * - BUNDLER_ALLOW_UNAUTHENTICATED   set to `1` to run without keys (local development only).
 * - BUNDLER_ALLOWED_CHAIN_IDS       optional comma separated allow-list, narrowing the chains in RPC_CONFIG.
 * - BUNDLER_PASSTHROUGH_METHODS     comma separated non-bundler methods forwarded to the chain node.
 *                                   Default: `eth_chainId`. Everything else is rejected.
 * - BUNDLER_MAX_BATCH_SIZE          max requests in one JSON-RPC batch. Default 10.
 * - BUNDLER_MAX_BODY_BYTES          max request body size. Default 131072.
 */

export const CODE_UNAUTHORIZED = -32010;
export const CODE_METHOD_NOT_ALLOWED = -32601;

const DEFAULT_PASSTHROUGH_METHODS = ['eth_chainId'];
const DEFAULT_MAX_BATCH_SIZE = 10;
const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
const MIN_API_KEY_LENGTH = 24;

const METHODS_WITH_ENTRY_POINT: string[] = [AA_METHODS.SEND_USER_OPERATION, AA_METHODS.ESTIMATE_USER_OPERATION_GAS];
const BUNDLER_METHODS: string[] = Object.values(AA_METHODS);

function list(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
}

function positiveInt(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

function digest(value: string): Buffer {
    return createHash('sha256').update(value).digest();
}

export function getApiKeys(): string[] {
    return list(process.env.BUNDLER_API_KEYS).filter((key) => key.length >= MIN_API_KEY_LENGTH);
}

export function isUnauthenticatedAllowed(): boolean {
    return process.env.BUNDLER_ALLOW_UNAUTHENTICATED === '1';
}

export function getMaxBodyBytes(): number {
    return positiveInt(process.env.BUNDLER_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
}

export function getMaxBatchSize(): number {
    return positiveInt(process.env.BUNDLER_MAX_BATCH_SIZE, DEFAULT_MAX_BATCH_SIZE);
}

export function getPassthroughMethods(): string[] {
    return process.env.BUNDLER_PASSTHROUGH_METHODS === undefined ? DEFAULT_PASSTHROUGH_METHODS : list(process.env.BUNDLER_PASSTHROUGH_METHODS);
}

function headerValue(headers: any, name: string): string {
    const value = headers?.[name];
    return typeof value === 'string' ? value.trim() : '';
}

export function extractApiKey(headers: any): string {
    const authorization = headerValue(headers, 'authorization');
    if (/^bearer\s+/i.test(authorization)) {
        return authorization.replace(/^bearer\s+/i, '').trim();
    }

    return headerValue(headers, 'x-api-key');
}

export function isAuthorized(headers: any): boolean {
    if (isUnauthenticatedAllowed()) {
        return true;
    }

    const presented = extractApiKey(headers);
    if (!presented) {
        return false;
    }

    const presentedDigest = digest(presented);
    let matched = false;
    for (const key of getApiKeys()) {
        // compare digests so the comparison is constant time and length independent
        if (timingSafeEqual(presentedDigest, digest(key))) {
            matched = true;
        }
    }

    return matched;
}

export function assertAuthorized(headers: any) {
    if (!isAuthorized(headers)) {
        throw new AppException(CODE_UNAUTHORIZED, 'Unauthorized');
    }
}

export function assertChainAllowed(chainId: any) {
    const supported =
        typeof chainId === 'number' &&
        Number.isSafeInteger(chainId) &&
        chainId > 0 &&
        Object.prototype.hasOwnProperty.call(RPC_CONFIG, String(chainId));
    if (!supported) {
        throw new AppException(-32001, `Unsupported chainId: ${String(chainId).slice(0, 32)}`);
    }

    const allowList = list(process.env.BUNDLER_ALLOWED_CHAIN_IDS);
    if (allowList.length > 0 && !allowList.includes(String(chainId))) {
        throw new AppException(-32001, `Unsupported chainId: ${chainId}`);
    }
}

export function assertBodyShape(body: any) {
    if (isPlainObject(body)) {
        return;
    }

    if (isArray(body) && body.length > 0 && body.length <= getMaxBatchSize() && body.every((item) => isPlainObject(item))) {
        return;
    }

    throw new AppException(-32600);
}

export function assertRequestAllowed(chainId: number, body: any) {
    const method = body?.method;
    if (typeof method !== 'string') {
        throw new AppException(-32600);
    }

    if (!BUNDLER_METHODS.includes(method) && !getPassthroughMethods().includes(method)) {
        throw new AppException(CODE_METHOD_NOT_ALLOWED, 'Method not allowed');
    }

    if (METHODS_WITH_ENTRY_POINT.includes(method)) {
        const entryPoint = isArray(body.params) ? body.params[1] : undefined;
        const supported: string[] = getBundlerConfig(chainId).SUPPORTED_ENTRYPOINTS ?? [];
        if (typeof entryPoint !== 'string' || !isAddress(entryPoint) || !supported.includes(getAddress(entryPoint))) {
            throw new AppException(-32003);
        }
    }
}

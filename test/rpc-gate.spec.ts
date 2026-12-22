import { RpcController } from '../src/modules/rpc/rpc.controller';
import { RpcService } from '../src/modules/rpc/services/rpc.service';
import { initializeBundlerConfig } from '../src/configs/bundler-common';
import {
    assertBodyShape,
    assertChainAllowed,
    assertRequestAllowed,
    getApiKeys,
    getMaxBodyBytes,
    isAuthorized,
} from '../src/modules/rpc/rpc-gate';

const KEY = 'test-key-0123456789abcdefghijklmnop';
const OTHER_KEY = 'other-key-0123456789abcdefghijklmnop';
const ENTRY_POINT = '0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789';
const CHAIN_ID = 100;
const ENV_NAMES = [
    'BUNDLER_API_KEYS',
    'BUNDLER_ALLOW_UNAUTHENTICATED',
    'BUNDLER_ALLOWED_CHAIN_IDS',
    'BUNDLER_PASSTHROUGH_METHODS',
    'BUNDLER_MAX_BATCH_SIZE',
    'BUNDLER_MAX_BODY_BYTES',
];

function fakeReply() {
    const reply: any = { statusCode: 0, payload: undefined };
    reply.status = (code: number) => {
        reply.statusCode = code;
        return reply;
    };
    reply.send = (payload: any) => {
        reply.payload = payload;
        return reply;
    };
    return reply;
}

function request(body: any, headers: any = {}) {
    return { headers, rawBody: typeof body === 'string' ? body : JSON.stringify(body) };
}

describe('rpc gate', () => {
    let handle: jest.Mock;
    let controller: RpcController;

    beforeAll(async () => {
        await initializeBundlerConfig();
    });

    beforeEach(() => {
        for (const name of ENV_NAMES) {
            delete process.env[name];
        }

        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        handle = jest.fn(async (chainId: number, body: any) => ({ jsonrpc: '2.0', id: body.id, result: 'ok' }));
        controller = new RpcController({ handle } as unknown as RpcService);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function call(body: any, headers: any = {}, query: any = { chainId: String(CHAIN_ID) }) {
        const reply = fakeReply();
        await controller._rpc(query, request(body, headers), reply);
        return reply;
    }

    describe('authentication', () => {
        it('rejects everything when no key is configured', async () => {
            const reply = await call({ id: 1, method: 'eth_supportedEntryPoints', params: [] });

            expect(reply.statusCode).toBe(401);
            expect(reply.payload.error.code).toBe(-32010);
            expect(handle).not.toHaveBeenCalled();
        });

        it('rejects a missing or wrong key', async () => {
            process.env.BUNDLER_API_KEYS = KEY;

            expect((await call({ id: 1, method: 'eth_supportedEntryPoints' })).statusCode).toBe(401);
            expect((await call({ id: 1, method: 'eth_supportedEntryPoints' }, { 'x-api-key': OTHER_KEY })).statusCode).toBe(401);
            expect((await call({ id: 1, method: 'eth_supportedEntryPoints' }, { authorization: `Bearer ${KEY}x` })).statusCode).toBe(401);
            expect(handle).not.toHaveBeenCalled();
        });

        it('does not parse the body before authenticating', async () => {
            process.env.BUNDLER_API_KEYS = KEY;

            const reply = await call('{not json');

            expect(reply.statusCode).toBe(401);
        });

        it('accepts a configured key in either header', async () => {
            process.env.BUNDLER_API_KEYS = `${OTHER_KEY}, ${KEY}`;

            const bearer = await call({ id: 1, method: 'eth_supportedEntryPoints' }, { authorization: `Bearer ${KEY}` });
            const apiKey = await call({ id: 2, method: 'eth_supportedEntryPoints' }, { 'x-api-key': OTHER_KEY });

            expect(bearer.statusCode).toBe(200);
            expect(bearer.payload.result).toBe('ok');
            expect(apiKey.statusCode).toBe(200);
            expect(handle).toHaveBeenCalledTimes(2);
        });

        it('ignores keys that are too short to be a secret', () => {
            process.env.BUNDLER_API_KEYS = 'short,,';

            expect(getApiKeys()).toEqual([]);
            expect(isAuthorized({ 'x-api-key': 'short' })).toBe(false);
            expect(isAuthorized({ 'x-api-key': '' })).toBe(false);
        });

        it('only opens up with the explicit opt-out', async () => {
            process.env.BUNDLER_ALLOW_UNAUTHENTICATED = 'true';
            expect((await call({ id: 1, method: 'eth_supportedEntryPoints' })).statusCode).toBe(401);

            process.env.BUNDLER_ALLOW_UNAUTHENTICATED = '1';
            expect((await call({ id: 1, method: 'eth_supportedEntryPoints' })).statusCode).toBe(200);
        });

        it('also guards the root route', async () => {
            const reply = fakeReply();
            await controller.rpc({ chainId: String(CHAIN_ID) }, request({ id: 1, method: 'eth_supportedEntryPoints' }), reply);

            expect(reply.statusCode).toBe(401);
        });
    });

    describe('validation', () => {
        const headers = { 'x-api-key': KEY };

        beforeEach(() => {
            process.env.BUNDLER_API_KEYS = KEY;
        });

        it('rejects chains that are not configured', async () => {
            for (const chainId of ['1', '0', '-100', '1.5', 'abc', '__proto__', 'constructor']) {
                const reply = await call({ id: 1, method: 'eth_supportedEntryPoints' }, headers, { chainId });
                expect(reply.payload.error.code).toBe(-32001);
            }

            expect(handle).not.toHaveBeenCalled();
        });

        it('honours the chain allow-list', async () => {
            process.env.BUNDLER_ALLOWED_CHAIN_IDS = '10200';

            expect(() => assertChainAllowed(100)).toThrow();
            expect(() => assertChainAllowed(10200)).not.toThrow();
        });

        it('does not forward arbitrary methods to the chain node', async () => {
            for (const method of ['eth_sendRawTransaction', 'eth_call', 'eth_getLogs', 'debug_traceTransaction', 'toString']) {
                const reply = await call({ id: 1, method, params: [] }, headers);
                expect(reply.payload.error.code).toBe(-32601);
            }

            expect(handle).not.toHaveBeenCalled();
        });

        it('forwards only the configured passthrough methods', async () => {
            expect((await call({ id: 1, method: 'eth_chainId' }, headers)).payload.result).toBe('ok');

            process.env.BUNDLER_PASSTHROUGH_METHODS = '';
            expect((await call({ id: 1, method: 'eth_chainId' }, headers)).payload.error.code).toBe(-32601);

            process.env.BUNDLER_PASSTHROUGH_METHODS = 'eth_blockNumber';
            expect((await call({ id: 1, method: 'eth_blockNumber' }, headers)).payload.result).toBe('ok');
        });

        it('rejects unsupported entry points before any work is done', async () => {
            const userOp = { sender: '0x0000000000000000000000000000000000000001' };
            const badEntryPoints = ['0x0000000000000000000000000000000000000001', 'nope', undefined, 5];

            for (const method of ['eth_sendUserOperation', 'eth_estimateUserOperationGas']) {
                for (const entryPoint of badEntryPoints) {
                    const reply = await call({ id: 1, method, params: [userOp, entryPoint] }, headers);
                    expect(reply.payload.error.code).toBe(-32003);
                }
            }

            expect(handle).not.toHaveBeenCalled();

            const ok = await call({ id: 1, method: 'eth_sendUserOperation', params: [userOp, ENTRY_POINT.toLowerCase()] }, headers);
            expect(ok.payload.result).toBe('ok');
        });

        it('limits batches', async () => {
            const item = { id: 1, method: 'eth_supportedEntryPoints' };

            expect((await call(Array(10).fill(item), headers)).payload).toHaveLength(10);
            expect((await call(Array(11).fill(item), headers)).payload.error.code).toBe(-32600);
            expect((await call([], headers)).payload.error.code).toBe(-32600);
            expect((await call([item, 'x'], headers)).payload.error.code).toBe(-32600);

            process.env.BUNDLER_MAX_BATCH_SIZE = '2';
            expect(() => assertBodyShape([item, item, item])).toThrow();
        });

        it('rejects bodies that are not JSON-RPC requests', async () => {
            expect((await call('"str"', headers)).payload.error.code).toBe(-32600);
            expect((await call('null', headers)).payload.error.code).toBe(-32600);
            expect((await call({ id: 1 }, headers)).payload.error.code).toBe(-32600);
            expect(() => assertRequestAllowed(CHAIN_ID, { method: 7 })).toThrow();
        });

        it('has a bounded body size', () => {
            expect(getMaxBodyBytes()).toBe(131072);

            process.env.BUNDLER_MAX_BODY_BYTES = 'garbage';
            expect(getMaxBodyBytes()).toBe(131072);

            process.env.BUNDLER_MAX_BODY_BYTES = '4096';
            expect(getMaxBodyBytes()).toBe(4096);
        });
    });
});

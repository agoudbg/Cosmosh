import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { PrismaClient } from '@prisma/client';
import { Client, type ClientCallback, type ClientChannel } from 'ssh2';

import type { AuditEventService } from '../audit/service.js';
import { PortForwardSessionService } from './session-service.js';

/**
 * Exercises the production connection handlers with Node streams and a detached SSH client.
 *
 * @returns Rule, transport state and entry points used by TCP and SSH listeners.
 */
const createConnectionFixture = () => {
  const service = new PortForwardSessionService({
    getDbClient: () => {
      throw new Error('Forwarding data must not require a database connection.');
    },
    auditEventService: { logEvent: async () => null } as unknown as AuditEventService,
    credentialEncryptionKey: Buffer.alloc(32),
  });
  const rule = { targetHost: '127.0.0.1', targetPort: 8080 };
  const runtime = {
    client: new Client(),
    localSockets: new Set<net.Socket>(),
    remoteSockets: new Set<net.Socket>(),
    channels: new Set<ClientChannel>(),
    activeConnectionCount: 0,
    lastError: undefined as string | undefined,
  };
  const handlers = service as unknown as {
    handleLocalTcpConnection(state: typeof runtime, socket: net.Socket, host: string, port: number): void;
    handleDynamicTcpConnection(state: typeof runtime, socket: net.Socket): void;
    pipeRemoteForwardConnection(config: typeof rule, state: typeof runtime, channel: ClientChannel): void;
  };
  return { handlers, runtime, rule };
};

test('SOCKS5 preserves bytes sent with CONNECT and while the SSH channel is opening', async (t) => {
  const { handlers, runtime } = createConnectionFixture();
  const socket = new net.Socket();
  const channel = new PassThrough();
  t.after(() => {
    socket.destroy();
    channel.destroy();
  });
  const received: Buffer[] = [];
  channel.on('data', (data: Buffer) => received.push(data));
  t.mock.method(socket, 'write', () => true);
  let accept: ClientCallback | undefined;
  runtime.client.forwardOut = (_src, _port, _host, _target, callback) => {
    accept = callback;
    return runtime.client;
  };
  handlers.handleDynamicTcpConnection(runtime, socket);
  socket.push(Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 31, 144, 65]));
  await setImmediate();
  assert.ok(accept);
  socket.push(Buffer.from('B'));
  await setImmediate();
  accept(undefined, channel as unknown as ClientChannel);
  socket.push(Buffer.from('C'));
  await setImmediate();
  assert.equal(Buffer.concat(received).toString(), 'ABC');
  assert.equal(socket.timeout, 0);
});

test('a late SSH channel is closed when the initiating socket already disconnected', async () => {
  const { handlers, runtime, rule } = createConnectionFixture();
  const socket = new net.Socket();
  let accept: ClientCallback | undefined;
  runtime.client.forwardOut = (_src, _port, _host, _target, callback) => {
    accept = callback;
    return runtime.client;
  };
  handlers.handleLocalTcpConnection(runtime, socket, rule.targetHost, rule.targetPort);
  socket.destroy();
  await setImmediate();
  assert.ok(accept);
  const channel = new PassThrough();
  accept(undefined, channel as unknown as ClientChannel);
  assert.equal(channel.destroyed, true);
  assert.equal(runtime.channels.size, 0);
  assert.equal(runtime.activeConnectionCount, 0);
});

test('a disconnected SSH client fails local channel setup without throwing out of the listener', async (t) => {
  const { handlers, runtime, rule } = createConnectionFixture();
  const socket = new net.Socket();
  t.after(() => {
    socket.destroy();
  });
  handlers.handleLocalTcpConnection(runtime, socket, rule.targetHost, rule.targetPort);
  await setImmediate();
  assert.equal(socket.destroyed, true);
  assert.equal(runtime.activeConnectionCount, 0);
  assert.ok(runtime.lastError);
});

test('remote forwarding releases the setup timeout on connect and closes both ends on timeout', async (t) => {
  for (const connected of [true, false]) {
    const { handlers, runtime, rule } = createConnectionFixture();
    const socket = new net.Socket();
    const channel = new PassThrough();
    t.after(() => {
      socket.destroy();
      channel.destroy();
    });
    const dial = t.mock.method(net, 'createConnection', () => socket);
    handlers.pipeRemoteForwardConnection(rule, runtime, channel as unknown as ClientChannel);
    dial.mock.restore();
    assert.equal(socket.timeout, 15_000);
    if (connected) {
      socket.emit('connect');
      assert.equal(socket.timeout, 0);
      socket.destroy();
    } else {
      socket.emit('timeout');
    }
    await setImmediate();
    assert.equal(channel.destroyed, true);
    assert.equal(runtime.activeConnectionCount, 0);
  }
});

test('PortForwardSessionService rejects concurrent starts for the same rule', async () => {
  let resolveRuleLookup: ((value: null) => void) | undefined;
  const ruleLookup = new Promise<null>((resolve) => {
    resolveRuleLookup = resolve;
  });
  const dbClient = {
    portForwardRule: {
      findUnique: () => ruleLookup,
    },
  } as unknown as PrismaClient;
  const auditEventService = {
    logEvent: async () => null,
  } as unknown as AuditEventService;
  const service = new PortForwardSessionService({
    getDbClient: () => dbClient,
    auditEventService,
    credentialEncryptionKey: Buffer.alloc(32),
  });
  const input = {
    locale: 'en' as const,
    ruleId: 'rule-1',
    connectTimeoutSec: 45,
  };

  const firstStart = service.startRule(input);
  assert.equal(service.isRuleActive(input.ruleId), true);

  const secondStart = await service.startRule(input);
  assert.deepEqual(secondStart, { type: 'active' });

  resolveRuleLookup?.(null);
  assert.deepEqual(await firstStart, { type: 'not-found' });
  assert.equal(service.isRuleActive(input.ruleId), false);
});

test('PortForwardSessionService contains unexpected-close persistence failures', async () => {
  const dbClient = {
    portForwardRule: {
      update: async () => {
        throw new Error('database unavailable');
      },
    },
  } as unknown as PrismaClient;
  const auditEventService = {
    logEvent: async () => null,
  } as unknown as AuditEventService;
  const service = new PortForwardSessionService({
    getDbClient: () => dbClient,
    auditEventService,
    credentialEncryptionKey: Buffer.alloc(32),
  });
  const fakeClient = new EventEmitter() as unknown as Client;
  let clientEnded = false;
  Object.assign(fakeClient, {
    end: () => {
      clientEnded = true;
    },
  });
  const testService = service as unknown as {
    activeRules: Map<string, unknown>;
    handleUnexpectedClose: (ruleId: string, message: string) => Promise<void>;
  };
  testService.activeRules.set('rule-1', {
    ruleId: 'rule-1',
    client: fakeClient,
    localServer: null,
    localSockets: new Set(),
    channels: new Set(),
    remoteSockets: new Set(),
    activeConnectionCount: 0,
    startedAt: new Date(),
  });

  const originalConsoleError = console.error;
  const loggedErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    await testService.handleUnexpectedClose('rule-1', 'connection lost');
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(testService.activeRules.has('rule-1'), false);
  assert.equal(clientEnded, true);
  assert.equal(loggedErrors.length, 1);
});

test('PortForwardSessionService removes active ownership before stopping transport', async () => {
  const now = new Date();
  const rule = {
    id: 'rule-1',
    name: 'Local web',
    type: 'local' as const,
    serverId: 'server-1',
    server: {
      name: 'Server',
      keychain: {},
    },
    localBindHost: '127.0.0.1',
    localBindPort: 8080,
    remoteBindHost: null,
    remoteBindPort: null,
    targetHost: '127.0.0.1',
    targetPort: 80,
    note: null,
    lastStartedAt: now,
    lastStoppedAt: now,
    lastFailureMessage: null,
    createdAt: now,
    updatedAt: now,
  };
  const dbClient = {
    portForwardRule: {
      findUnique: async () => rule,
      update: async () => rule,
    },
  } as unknown as PrismaClient;
  const auditEventService = {
    logEvent: async () => null,
  } as unknown as AuditEventService;
  const service = new PortForwardSessionService({
    getDbClient: () => dbClient,
    auditEventService,
    credentialEncryptionKey: Buffer.alloc(32),
  });
  const testService = service as unknown as {
    activeRules: Map<string, unknown>;
    disposeRuntimeState: (runtimeState: unknown) => Promise<void>;
  };
  const runtimeState = {
    ruleId: rule.id,
  };
  testService.activeRules.set(rule.id, runtimeState);
  let wasActiveDuringDispose = true;
  testService.disposeRuntimeState = async () => {
    wasActiveDuringDispose = testService.activeRules.has(rule.id);
  };

  const result = await service.stopRule(rule.id);

  assert.equal(result.type, 'success');
  assert.equal(wasActiveDuringDispose, false);
});

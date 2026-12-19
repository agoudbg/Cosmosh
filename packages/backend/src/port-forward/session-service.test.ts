import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { PrismaClient } from '@prisma/client';
import { Client, type ClientCallback, type ClientChannel } from 'ssh2';

import type { AuditEventService } from '../audit/service.js';
import { encryptSensitiveValue } from '../ssh/crypto.js';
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

/**
 * Holds a write at the SSH boundary while the TCP peer sends a final response and EOF.
 *
 * @param t Test context for restoring socket methods.
 * @param mode Forwarding direction to exercise.
 * @returns The blocked write and owning runtime for cleanup assertions.
 */
const blockFinalWrite = async (t: TestContext, mode: 'local' | 'dynamic' | 'remote') => {
  const { handlers, runtime, rule } = createConnectionFixture();
  const socket = new net.Socket();
  let finishWrite: (() => void) | undefined;
  const channel = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      finishWrite = done;
    },
  });
  t.after(() => {
    socket.destroy();
    channel.destroy();
  });
  const transport = channel as unknown as ClientChannel;
  if (mode === 'remote') {
    const dial = t.mock.method(net, 'createConnection', () => socket);
    handlers.pipeRemoteForwardConnection(rule, runtime, transport);
    dial.mock.restore();
    socket.emit('connect');
  } else {
    runtime.client.forwardOut = (_src, _port, _host, _target, callback) => {
      assert.ok(callback);
      callback(undefined, transport);
      return runtime.client;
    };
    if (mode === 'local') {
      handlers.handleLocalTcpConnection(runtime, socket, rule.targetHost, rule.targetPort);
    } else {
      t.mock.method(socket, 'write', () => true);
      handlers.handleDynamicTcpConnection(runtime, socket);
      socket.push(Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 31, 144]));
      await setImmediate();
    }
  }
  socket.push(Buffer.from('response'));
  socket.push(null);
  await setImmediate();
  assert.ok(finishWrite);
  assert.equal(socket.readableEnded, true);
  assert.equal(channel.writableEnded, true);
  assert.equal(channel.writableFinished, false);
  assert.equal(socket.destroyed, true);
  return { runtime, channel, finishWrite };
};

for (const mode of ['remote', 'local', 'dynamic'] as const) {
  test(`${mode} forwarding drains pending SSH writes after a clean TCP EOF`, async (t) => {
    const { runtime, channel, finishWrite } = await blockFinalWrite(t, mode);
    assert.equal(channel.destroyed, false);
    assert.equal(runtime.channels.size, 1);
    assert.equal(runtime.activeConnectionCount, 1);
    finishWrite();
    await setImmediate();
    assert.equal(channel.writableFinished, true);
    assert.equal(channel.destroyed, true);
    assert.equal(runtime.channels.size, 0);
    assert.equal(runtime.remoteSockets.size + runtime.localSockets.size, 0);
    assert.equal(runtime.activeConnectionCount, 0);
  });
}

for (const event of ['error', 'close'] as const) {
  test(`a channel ${event} releases a pending write without waiting for finish`, async (t) => {
    const { runtime, channel } = await blockFinalWrite(t, 'remote');
    const error = event === 'error' ? new Error('Peer reset') : undefined;
    channel.destroy(error);
    await setImmediate();
    assert.equal(runtime.lastError, error?.message);
    assert.equal(runtime.channels.size, 0);
    assert.equal(runtime.remoteSockets.size, 0);
    assert.equal(runtime.activeConnectionCount, 0);
  });
}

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

/**
 * Runs the public rule lifecycle with an in-memory database and controlled SSH events.
 *
 * @param t Test context that restores the SSH connection boundary.
 * @param pauseAt Optional connection phase to resume explicitly from the test.
 * @returns Service, start input and observable transport and persistence events.
 */
const createRemoteRuleFixture = (t: TestContext, pauseAt?: 'authentication' | 'listener') => {
  const key = Buffer.alloc(32);
  const clients: Client[] = [];
  const ended: Client[] = [];
  const resume: Array<() => void> = [];
  const updates: Array<{ lastFailureMessage?: string | null }> = [];
  const rule = {
    id: 'remote-1',
    name: 'Remote web',
    type: 'remote',
    remoteBindHost: '127.0.0.1',
    remoteBindPort: 8080,
    targetHost: '127.0.0.1',
    targetPort: 80,
    createdAt: new Date(),
    updatedAt: new Date(),
    server: {
      name: 'Server',
      host: '127.0.0.1',
      port: 22,
      proxyMode: 'off',
      keychain: { authType: 'password', passwordEncrypted: encryptSensitiveValue('fixture', key) },
    },
  };
  const db = {
    sshKnownHost: { findMany: async () => [] },
    portForwardRule: {
      findUnique: async () => rule,
      update: async ({ data }: { data: { lastFailureMessage?: string | null } }) => {
        updates.push(data);
        return { ...rule, ...data };
      },
    },
  };
  const service = new PortForwardSessionService({
    getDbClient: () => db as unknown as PrismaClient,
    auditEventService: { logEvent: async () => null } as unknown as AuditEventService,
    credentialEncryptionKey: key,
  });
  t.mock.method(Client.prototype, 'connect', function (this: Client) {
    clients.push(this);
    this.forwardIn = (_host, port, done) => {
      if (pauseAt === 'listener') {
        resume.push(() => done?.(undefined, port));
      } else {
        done?.(undefined, port);
      }
      return this;
    };
    this.unforwardIn = (_host, _port, done) => {
      done?.();
      return this;
    };
    this.end = () => {
      ended.push(this);
      return this;
    };
    if (pauseAt === 'authentication') {
      resume.push(() => this.emit('ready'));
    } else {
      this.emit('ready');
    }
    return this;
  });
  const input = { ruleId: rule.id, locale: 'en' as const, connectTimeoutSec: 5 };
  return { service, input, clients, ended, updates, db, resume };
};

for (const phase of ['authentication', 'listener'] as const) {
  for (const action of ['stopRule', 'stop'] as const) {
    test(`${action} cancels an in-flight start during ${phase}`, async (t) => {
      const { service, input, resume, updates } = createRemoteRuleFixture(t, phase);
      const start = service.startRule(input);
      await setImmediate();
      assert.equal(resume.length, 1);
      assert.equal(service.isRuleActive(input.ruleId), true);
      const stop = action === 'stop' ? service.stop() : service.stopRule(input.ruleId);
      await setImmediate();
      resume[0]();
      await stop;
      assert.equal((await start).type, 'failed');
      assert.equal(service.isRuleActive(input.ruleId), false);
      assert.equal(updates.length, action === 'stop' ? 0 : 1);
      assert.equal(
        updates.some((update) => 'lastFailureMessage' in update),
        false,
      );
    });
  }
}

test('late SSH errors and close events cannot stop a restarted rule', async (t) => {
  const { service, input, clients, ended, updates } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  assert.equal((await service.stopRule(input.ruleId)).type, 'success');
  assert.equal((await service.startRule(input)).type, 'success');
  clients[0].emit('error', new Error('previous transport'));
  clients[0].emit('close');
  await setImmediate();
  assert.equal(service.isRuleActive(input.ruleId), true);
  assert.deepEqual(ended, [clients[0]]);
  assert.equal(updates.length, 3);
  await service.stop();
  assert.deepEqual(ended, clients);
});

test('an unexpected SSH close completes remote forwarding cleanup without a live transport', async (t) => {
  const { service, input, clients, ended, updates } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  clients[0].unforwardIn = Client.prototype.unforwardIn;
  clients[0].emit('close');
  await setImmediate();
  assert.equal(service.isRuleActive(input.ruleId), false);
  assert.deepEqual(ended, clients);
  assert.ok(updates.at(-1)?.lastFailureMessage);
});

test('PortForwardSessionService contains unexpected-close persistence failures', async (t) => {
  const { service, input, clients, ended, db } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  db.portForwardRule.update = async () => {
    throw new Error('database unavailable');
  };
  const logged = t.mock.method(console, 'error', () => undefined);
  clients[0].emit('error', new Error('connection lost'));
  await setImmediate();
  assert.equal(service.isRuleActive(input.ruleId), false);
  assert.deepEqual(ended, clients);
  assert.equal(logged.mock.callCount(), 1);
});

test('PortForwardSessionService removes active ownership before stopping transport', async (t) => {
  const { service, input, clients, ended, updates } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  let activeDuringStop = true;
  clients[0].unforwardIn = (_host, _port, done) => {
    activeDuringStop = service.isRuleActive(input.ruleId);
    clients[0].emit('close');
    done?.();
    return clients[0];
  };
  assert.equal((await service.stopRule(input.ruleId)).type, 'success');
  assert.equal(activeDuringStop, false);
  assert.deepEqual(ended, clients);
  assert.equal(updates.length, 2);
});

test('remote stop closes existing connections before awaiting listener cancellation', async (t) => {
  const { service, input, clients } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  const socket = new net.Socket();
  const channel = new PassThrough();
  t.after(() => {
    socket.destroy();
    channel.destroy();
  });
  const dial = t.mock.method(net, 'createConnection', () => socket);
  clients[0].emit(
    'tcp connection',
    {},
    () => channel,
    () => assert.fail('Expected a forwarded connection.'),
  );
  dial.mock.restore();
  socket.emit('connect');
  assert.equal(socket.destroyed, false);
  let closedAtCancellation = false;
  clients[0].unforwardIn = (_host, _port, done) => {
    closedAtCancellation = socket.destroyed && channel.destroyed;
    done?.();
    return clients[0];
  };
  assert.equal((await service.stopRule(input.ruleId)).type, 'success');
  assert.equal(closedAtCancellation, true);
});

test('shutdown finishes within the main process grace period when listener cancellation stalls', async (t) => {
  const { service, input, clients } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged = t.mock.method(console, 'warn', () => undefined);
  const destroy = t.mock.method(clients[0], 'destroy');
  let acknowledge: (() => void) | undefined;
  clients[0].unforwardIn = (_host, _port, done) => {
    acknowledge = () => done?.();
    return clients[0];
  };
  const stopping = service.stop();
  await setImmediate();
  assert.ok(acknowledge);
  assert.equal(destroy.mock.callCount(), 0);
  t.mock.timers.tick(3_999);
  await setImmediate();
  const destroyedInTime = destroy.mock.callCount();
  acknowledge();
  await stopping;
  assert.equal(destroyedInTime, 1);
  assert.equal(logged.mock.callCount(), 1);
});

test('an SSH disconnect during explicit remote stop does not interrupt cleanup', async (t) => {
  const { service, input, clients, ended, updates } = createRemoteRuleFixture(t);
  assert.equal((await service.startRule(input)).type, 'success');
  clients[0].unforwardIn = Client.prototype.unforwardIn;
  const logged = t.mock.method(console, 'warn', () => undefined);
  assert.equal((await service.stopRule(input.ruleId)).type, 'success');
  assert.equal(service.isRuleActive(input.ruleId), false);
  assert.deepEqual(ended, clients);
  assert.equal(updates.length, 2);
  assert.equal(logged.mock.callCount(), 1);
});

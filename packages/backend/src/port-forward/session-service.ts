import { randomUUID } from 'node:crypto';
import net from 'node:net';

import type { Prisma, PrismaClient } from '@prisma/client';
import type { Client, ClientChannel } from 'ssh2';

import type { AuditEventService } from '../audit/service.js';
import type { AuditEventInput } from '../audit/types.js';
import { createI18n, type I18nInstance, type Locale } from '../i18n-bridge.js';
import { openSshClient } from '../ssh/connect.js';
import { handleSocks5Greeting, parseSocks5ConnectRequest, writeSocks5Response } from './socks5.js';

type GetDbClient = () => PrismaClient;

type PortForwardRuleWithServer = Prisma.PortForwardRuleGetPayload<{
  include: {
    server: {
      include: {
        keychain: true;
      };
    };
  };
}>;

type PortForwardRuntimeState = {
  ruleId: string;
  client: Client;
  localServer: net.Server | null;
  localSockets: Set<net.Socket>;
  channels: Set<ClientChannel>;
  remoteSockets: Set<net.Socket>;
  activeConnectionCount: number;
  startedAt: Date;
  boundHost?: string;
  boundPort?: number;
  lastError?: string;
  tcpConnectionListener?: (
    details: { destIP: string; destPort: number; srcIP: string; srcPort: number },
    accept: () => ClientChannel,
    reject: () => void,
  ) => void;
};

export type PortForwardRuntime = {
  status: 'stopped' | 'running';
  activeConnectionCount: number;
  boundHost?: string;
  boundPort?: number;
  startedAt?: string;
  lastError?: string;
};

export type PortForwardRuleItem = {
  id: string;
  name: string;
  type: 'local' | 'remote' | 'dynamic';
  serverId: string;
  serverName?: string;
  localBindHost?: string;
  localBindPort?: number;
  remoteBindHost?: string;
  remoteBindPort?: number;
  targetHost?: string;
  targetPort?: number;
  note?: string;
  lastStartedAt?: string;
  lastStoppedAt?: string;
  lastFailureMessage?: string;
  runtime: PortForwardRuntime;
  createdAt: string;
  updatedAt: string;
};

export type StartPortForwardRuleInput = {
  locale: Locale;
  requestId?: string;
  ruleId: string;
  connectTimeoutSec: number;
  systemProxyRules?: string;
};

export type StartPortForwardRuleResult =
  | {
      type: 'success';
      item: PortForwardRuleItem;
    }
  | {
      type: 'not-found';
    }
  | {
      type: 'active';
    }
  | {
      type: 'host-untrusted';
      serverId: string;
      host: string;
      port: number;
      algorithm: 'sha256';
      fingerprint: string;
    }
  | {
      type: 'failed';
      message: string;
    };

export type StopPortForwardRuleResult =
  | {
      type: 'success';
      item: PortForwardRuleItem;
    }
  | {
      type: 'not-found';
    };

const MAX_ACTIVE_CONNECTIONS_PER_RULE = 64;
const FORWARD_CONNECTION_TIMEOUT_MS = 15_000;
// Leave time for the rest of backend shutdown within Main's four-second grace period.
const REMOTE_LISTENER_CANCEL_TIMEOUT_MS = 2_000;

/**
 * Maps a persisted rule and in-memory runtime state into API item shape.
 */
const mapPortForwardRuleItem = (
  rule: PortForwardRuleWithServer,
  runtimeState: PortForwardRuntimeState | undefined,
): PortForwardRuleItem => {
  return {
    id: rule.id,
    name: rule.name,
    type: rule.type,
    serverId: rule.serverId,
    serverName: rule.server.name,
    localBindHost: rule.localBindHost ?? undefined,
    localBindPort: rule.localBindPort ?? undefined,
    remoteBindHost: rule.remoteBindHost ?? undefined,
    remoteBindPort: rule.remoteBindPort ?? undefined,
    targetHost: rule.targetHost ?? undefined,
    targetPort: rule.targetPort ?? undefined,
    note: rule.note ?? undefined,
    lastStartedAt: rule.lastStartedAt?.toISOString(),
    lastStoppedAt: rule.lastStoppedAt?.toISOString(),
    lastFailureMessage: rule.lastFailureMessage ?? undefined,
    runtime: runtimeState
      ? {
          status: 'running',
          activeConnectionCount: runtimeState.activeConnectionCount,
          boundHost: runtimeState.boundHost,
          boundPort: runtimeState.boundPort,
          startedAt: runtimeState.startedAt.toISOString(),
          lastError: runtimeState.lastError,
        }
      : {
          status: 'stopped',
          activeConnectionCount: 0,
        },
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  };
};

/**
 * Manages active SSH local, remote, and dynamic port-forwarding sessions.
 */
export class PortForwardSessionService {
  private readonly getDbClient: GetDbClient;

  private readonly auditEventService: AuditEventService;

  private readonly credentialEncryptionKey: Buffer;

  private readonly activeRules = new Map<string, PortForwardRuntimeState>();

  private readonly startingRules = new Map<
    string,
    { controller: AbortController; result: Promise<StartPortForwardRuleResult> }
  >();

  public constructor(options: {
    getDbClient: GetDbClient;
    auditEventService: AuditEventService;
    credentialEncryptionKey: Buffer;
  }) {
    this.getDbClient = options.getDbClient;
    this.auditEventService = options.auditEventService;
    this.credentialEncryptionKey = options.credentialEncryptionKey;
  }

  /**
   * Lists persisted rules with current in-memory runtime state.
   */
  public async listRules(): Promise<PortForwardRuleItem[]> {
    const rules = await this.getDbClient().portForwardRule.findMany({
      include: {
        server: {
          include: {
            keychain: true,
          },
        },
      },
      orderBy: {
        updatedAt: 'desc',
      },
    });

    return rules.map((rule) => mapPortForwardRuleItem(rule, this.activeRules.get(rule.id)));
  }

  /**
   * Checks whether one rule has an active runtime entry.
   */
  public isRuleActive(ruleId: string): boolean {
    return this.activeRules.has(ruleId) || this.startingRules.has(ruleId);
  }

  /**
   * Starts one stopped port-forwarding rule.
   */
  public async startRule(input: StartPortForwardRuleInput): Promise<StartPortForwardRuleResult> {
    if (this.isRuleActive(input.ruleId)) {
      return { type: 'active' };
    }

    const controller = new AbortController();
    const result = this.startRuleInternal(input, controller.signal);
    this.startingRules.set(input.ruleId, { controller, result });

    try {
      return await result;
    } finally {
      this.startingRules.delete(input.ruleId);
    }
  }

  /**
   * Stops an in-flight handshake and waits for listener setup to relinquish ownership.
   *
   * @param ruleId Rule being stopped.
   * @returns Resolves when the startup can no longer publish a new runtime.
   */
  private async cancelRuleStart(ruleId: string): Promise<void> {
    const pending = this.startingRules.get(ruleId);
    if (!pending) {
      return;
    }

    pending.controller.abort();
    try {
      await pending.result;
    } catch (error: unknown) {
      console.warn('[port-forward] Rule startup failed during stop.', { ruleId, error });
    }
  }

  /**
   * Performs one exclusive rule startup after the in-flight guard is acquired.
   *
   * @param input Rule startup request.
   * @param signal Aborted by a manual stop or backend shutdown.
   * @returns Normalized startup result.
   */
  private async startRuleInternal(
    input: StartPortForwardRuleInput,
    signal: AbortSignal,
  ): Promise<StartPortForwardRuleResult> {
    const i18n = createI18n({ locale: input.locale, fallbackLocale: 'en' });
    const cancelled = { type: 'failed', message: i18n.t('errors.portForward.startCancelled') } as const;
    const db = this.getDbClient();
    const rule = await this.findRule(input.ruleId);
    if (signal.aborted) {
      return cancelled;
    }
    if (!rule) {
      return { type: 'not-found' };
    }

    const trustedKeys = await db.sshKnownHost.findMany({
      where: {
        host: rule.server.host,
        port: rule.server.port,
        trusted: true,
        keyType: 'sha256',
      },
      select: {
        fingerprint: true,
      },
    });

    const strictHostKey = rule.server.strictHostKey;
    const openResult = await openSshClient(rule.server, {
      connectTimeoutSec: input.connectTimeoutSec,
      db,
      signal,
      systemProxyRules: input.systemProxyRules,
      strictHostKey,
      trustedFingerprintSet: new Set(trustedKeys.map((item) => item.fingerprint)),
      credentialEncryptionKey: this.credentialEncryptionKey,
      t: i18n.t,
    });

    if (signal.aborted) {
      if (openResult.type === 'ready') {
        openResult.lifecycleMonitor.releaseAfterClose();
        openResult.client.end();
      }
      return cancelled;
    }

    if (openResult.type === 'host-untrusted') {
      this.logAuditEvent({
        category: 'port-forward',
        action: 'start',
        outcome: 'failure',
        severity: 'warning',
        entityType: 'port-forward-rule',
        entityId: rule.id,
        requestId: input.requestId,
        metadata: {
          serverId: rule.serverId,
          host: rule.server.host,
          port: rule.server.port,
          strictHostKey,
          fingerprint: openResult.fingerprint,
          reason: openResult.message,
          proxyMode: openResult.proxyMetadata?.mode,
          proxyProtocol: openResult.proxyMetadata?.protocol,
        },
      });

      return {
        type: 'host-untrusted',
        serverId: rule.serverId,
        host: rule.server.host,
        port: rule.server.port,
        algorithm: 'sha256',
        fingerprint: openResult.fingerprint,
      };
    }

    if (openResult.type === 'failed') {
      await this.persistStartFailure(rule.id, openResult.message);
      this.logStartFailure(rule, input.requestId, openResult.message, openResult.proxyMetadata);
      return { type: 'failed', message: openResult.message };
    }

    const runtimeState: PortForwardRuntimeState = {
      ruleId: rule.id,
      client: openResult.client,
      localServer: null,
      localSockets: new Set(),
      channels: new Set(),
      remoteSockets: new Set(),
      activeConnectionCount: 0,
      startedAt: new Date(),
    };

    const abortSetup = (): void => {
      openResult.client.destroy();
    };
    signal.addEventListener('abort', abortSetup, { once: true });
    try {
      if (rule.type === 'local') {
        await this.startLocalRule(rule, runtimeState, i18n.t);
      } else if (rule.type === 'dynamic') {
        await this.startDynamicRule(rule, runtimeState, i18n.t);
      } else {
        await this.startRemoteRule(rule, runtimeState, i18n.t);
      }
      signal.throwIfAborted();
    } catch (error: unknown) {
      openResult.lifecycleMonitor.releaseAfterClose();
      await this.disposeRuntimeState(runtimeState, signal.aborted ? 'transport-failure' : 'stop');
      if (signal.aborted) {
        return cancelled;
      }
      const message = this.resolveErrorMessage(error, i18n.t('errors.portForward.startFailedNoReason'));
      await this.persistStartFailure(rule.id, message);
      this.logStartFailure(rule, input.requestId, message, openResult.proxyMetadata);
      return { type: 'failed', message };
    } finally {
      signal.removeEventListener('abort', abortSetup);
    }

    this.activeRules.set(rule.id, runtimeState);
    let updatedRule: PortForwardRuleWithServer;
    try {
      updatedRule = await db.portForwardRule.update({
        where: {
          id: rule.id,
        },
        data: {
          lastStartedAt: runtimeState.startedAt,
          lastFailureMessage: null,
        },
        include: {
          server: {
            include: {
              keychain: true,
            },
          },
        },
      });
    } catch (error: unknown) {
      this.activeRules.delete(rule.id);
      openResult.lifecycleMonitor.releaseAfterClose();
      await this.disposeRuntimeState(runtimeState);
      throw error;
    }

    const handleClientClose = (): void => {
      void this.handleUnexpectedClose(runtimeState, i18n.t('errors.portForward.sshConnectionClosed'));
    };

    const handleClientError = (error: Error): void => {
      void this.handleUnexpectedClose(runtimeState, error.message);
    };

    openResult.client.on('close', handleClientClose);
    openResult.client.on('error', handleClientError);
    openResult.lifecycleMonitor.release();

    const guardedClientError = openResult.lifecycleMonitor.readError();
    const guardedFailureMessage =
      guardedClientError?.message ??
      (openResult.lifecycleMonitor.isClosed() ? i18n.t('errors.portForward.sshConnectionClosed') : null);
    if (guardedFailureMessage) {
      await this.handleUnexpectedClose(runtimeState, guardedFailureMessage);
      this.logStartFailure(rule, input.requestId, guardedFailureMessage, openResult.proxyMetadata);
      return { type: 'failed', message: guardedFailureMessage };
    }

    this.logAuditEvent({
      category: 'port-forward',
      action: 'start',
      outcome: 'success',
      severity: 'warning',
      entityType: 'port-forward-rule',
      entityId: rule.id,
      requestId: input.requestId,
      metadata: {
        ...this.buildAuditMetadata(updatedRule),
        proxyMode: openResult.proxyMetadata.mode,
        proxyProtocol: openResult.proxyMetadata.protocol,
      },
    });

    return {
      type: 'success',
      item: mapPortForwardRuleItem(updatedRule, runtimeState),
    };
  }

  /**
   * Stops one active rule and keeps stopped rules idempotent.
   */
  public async stopRule(ruleId: string): Promise<StopPortForwardRuleResult> {
    await this.cancelRuleStart(ruleId);
    const rule = await this.findRule(ruleId);
    if (!rule) {
      return { type: 'not-found' };
    }

    const runtimeState = this.activeRules.get(ruleId);
    if (runtimeState) {
      this.activeRules.delete(ruleId);
      await this.disposeRuntimeState(runtimeState);
    }

    const updatedRule = await this.getDbClient().portForwardRule.update({
      where: {
        id: ruleId,
      },
      data: {
        lastStoppedAt: new Date(),
      },
      include: {
        server: {
          include: {
            keychain: true,
          },
        },
      },
    });

    this.logAuditEvent({
      category: 'port-forward',
      action: 'stop',
      outcome: 'success',
      severity: 'info',
      entityType: 'port-forward-rule',
      entityId: rule.id,
      metadata: this.buildAuditMetadata(updatedRule),
    });

    return {
      type: 'success',
      item: mapPortForwardRuleItem(updatedRule, undefined),
    };
  }

  /**
   * Stops all active rules during backend shutdown.
   */
  public async stop(): Promise<void> {
    await Promise.all(Array.from(this.startingRules.keys(), (ruleId) => this.cancelRuleStart(ruleId)));
    const entries = [...this.activeRules.values()];
    this.activeRules.clear();
    await Promise.all(entries.map((entry) => this.disposeRuntimeState(entry)));
  }

  private async findRule(ruleId: string): Promise<PortForwardRuleWithServer | null> {
    return await this.getDbClient().portForwardRule.findUnique({
      where: {
        id: ruleId,
      },
      include: {
        server: {
          include: {
            keychain: true,
          },
        },
      },
    });
  }

  private async startLocalRule(
    rule: PortForwardRuleWithServer,
    runtimeState: PortForwardRuntimeState,
    t: I18nInstance['t'],
  ): Promise<void> {
    if (!rule.localBindHost || !rule.localBindPort || !rule.targetHost || !rule.targetPort) {
      throw new Error(t('errors.validation.invalidPayload'));
    }

    const localServer = net.createServer((socket) => {
      this.handleLocalTcpConnection(runtimeState, socket, rule.targetHost ?? '', rule.targetPort ?? 0);
    });
    runtimeState.localServer = localServer;
    await this.listen(localServer, rule.localBindHost, rule.localBindPort);
    runtimeState.boundHost = rule.localBindHost;
    runtimeState.boundPort = rule.localBindPort;
  }

  private async startDynamicRule(
    rule: PortForwardRuleWithServer,
    runtimeState: PortForwardRuntimeState,
    t: I18nInstance['t'],
  ): Promise<void> {
    if (!rule.localBindHost || !rule.localBindPort) {
      throw new Error(t('errors.validation.invalidPayload'));
    }

    const localServer = net.createServer((socket) => {
      this.handleDynamicTcpConnection(runtimeState, socket);
    });
    runtimeState.localServer = localServer;
    await this.listen(localServer, rule.localBindHost, rule.localBindPort);
    runtimeState.boundHost = rule.localBindHost;
    runtimeState.boundPort = rule.localBindPort;
  }

  private async startRemoteRule(
    rule: PortForwardRuleWithServer,
    runtimeState: PortForwardRuntimeState,
    t: I18nInstance['t'],
  ): Promise<void> {
    if (!rule.remoteBindHost || !rule.remoteBindPort || !rule.targetHost || !rule.targetPort) {
      throw new Error(t('errors.validation.invalidPayload'));
    }

    runtimeState.tcpConnectionListener = (_details, accept, reject) => {
      if (runtimeState.activeConnectionCount >= MAX_ACTIVE_CONNECTIONS_PER_RULE) {
        reject();
        return;
      }

      let channel: ClientChannel;
      try {
        channel = accept();
      } catch {
        reject();
        return;
      }

      this.pipeRemoteForwardConnection(rule, runtimeState, channel);
    };
    runtimeState.client.on('tcp connection', runtimeState.tcpConnectionListener);
    await this.forwardIn(runtimeState.client, rule.remoteBindHost, rule.remoteBindPort);
    runtimeState.boundHost = rule.remoteBindHost;
    runtimeState.boundPort = rule.remoteBindPort;
  }

  private handleLocalTcpConnection(
    runtimeState: PortForwardRuntimeState,
    socket: net.Socket,
    targetHost: string,
    targetPort: number,
  ): void {
    if (runtimeState.activeConnectionCount >= MAX_ACTIVE_CONNECTIONS_PER_RULE) {
      socket.destroy();
      return;
    }

    const attach = this.trackForwardSocket(runtimeState, socket, 'local');
    this.openForwardChannel(runtimeState, socket, targetHost, targetPort, 'local', attach);
  }

  private handleDynamicTcpConnection(runtimeState: PortForwardRuntimeState, socket: net.Socket): void {
    if (runtimeState.activeConnectionCount >= MAX_ACTIVE_CONNECTIONS_PER_RULE) {
      socket.destroy();
      return;
    }

    let stage: 'greeting' | 'request' | 'piping' = 'greeting';
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const attach = this.trackForwardSocket(runtimeState, socket, 'local');

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);

      if (stage === 'greeting') {
        if (buffer.length < 2) {
          return;
        }

        const methodCount = buffer[1] ?? 0;
        if (buffer.length < 2 + methodCount) {
          return;
        }

        const remaining = handleSocks5Greeting(socket, buffer);
        if (remaining === null) {
          socket.destroy();
          return;
        }

        buffer = remaining;
        stage = 'request';
      }

      if (stage !== 'request') {
        return;
      }

      const request = parseSocks5ConnectRequest(buffer);
      if (request.type === 'need-more-data') {
        return;
      }

      if (request.type === 'unsupported' || request.type === 'invalid') {
        writeSocks5Response(socket, request.code);
        socket.destroy();
        return;
      }

      stage = 'piping';
      // Removing a data listener alone leaves the socket flowing while SSH opens the channel.
      socket.pause();
      socket.off('data', onData);
      const remaining = buffer.subarray(request.consumedBytes);
      if (remaining.length > 0) {
        socket.unshift(remaining);
      }
      socket.setTimeout(FORWARD_CONNECTION_TIMEOUT_MS);
      this.openForwardChannel(runtimeState, socket, request.host, request.port, 'dynamic', attach);
    };

    socket.on('data', onData);
  }

  /**
   * Opens the outgoing channel for an accepted local socket. SSH can disconnect
   * before the request is submitted or while the channel is pending.
   *
   * @param runtimeState Runtime owning the connection.
   * @param socket Accepted local client socket.
   * @param targetHost Destination seen by the SSH server.
   * @param targetPort Destination TCP port.
   * @param mode Whether to acknowledge a SOCKS5 CONNECT before starting the pipes.
   * @param attach Binds the opened SSH channel to the tracked socket.
   * @returns Nothing.
   */
  private openForwardChannel(
    runtimeState: PortForwardRuntimeState,
    socket: net.Socket,
    targetHost: string,
    targetPort: number,
    mode: 'local' | 'dynamic',
    attach: (channel: ClientChannel) => void,
  ): void {
    const fail = (error: unknown): void => {
      runtimeState.lastError = error instanceof Error ? error.message : String(error);
      if (mode === 'dynamic' && !socket.destroyed) {
        writeSocks5Response(socket, 0x05);
      }
      socket.destroy();
    };

    try {
      runtimeState.client.forwardOut(
        socket.remoteAddress ?? '127.0.0.1',
        socket.remotePort ?? 0,
        targetHost,
        targetPort,
        (error, channel) => {
          if (error) {
            fail(error);
            return;
          }
          if (socket.destroyed) {
            channel.destroy();
            return;
          }

          if (mode === 'dynamic') {
            writeSocks5Response(socket, 0x00);
          }
          attach(channel);
          this.pipeSocketAndChannel(socket, channel);
        },
      );
    } catch (error: unknown) {
      fail(error);
    }
  }

  private pipeRemoteForwardConnection(
    rule: PortForwardRuleWithServer,
    runtimeState: PortForwardRuntimeState,
    channel: ClientChannel,
  ): void {
    if (!rule.targetHost || !rule.targetPort) {
      channel.destroy();
      return;
    }

    const socket = net.createConnection({ host: rule.targetHost, port: rule.targetPort });
    const attach = this.trackForwardSocket(runtimeState, socket, 'remote');
    attach(channel);
    socket.once('connect', () => this.pipeSocketAndChannel(socket, channel));
    channel.once('close', () => socket.destroy());
  }

  private pipeSocketAndChannel(socket: net.Socket, channel: ClientChannel): void {
    socket.setTimeout(0);
    socket.pipe(channel);
    channel.pipe(socket);
  }

  /**
   * Owns one connection from TCP setup through the last buffered SSH write.
   *
   * @param runtimeState Rule runtime that owns the connection.
   * @param socket Accepted local socket or outbound connection to the local target.
   * @param side Which socket collection should own this connection.
   * @returns A callback to attach the SSH channel once available.
   */
  private trackForwardSocket(
    runtimeState: PortForwardRuntimeState,
    socket: net.Socket,
    side: 'local' | 'remote',
  ): (channel: ClientChannel) => void {
    const sockets = side === 'local' ? runtimeState.localSockets : runtimeState.remoteSockets;
    sockets.add(socket);
    runtimeState.activeConnectionCount += 1;
    let channel: ClientChannel | undefined;

    const release = (): void => {
      if (!sockets.delete(socket)) {
        return;
      }
      runtimeState.activeConnectionCount -= 1;
      if (channel && runtimeState.channels.delete(channel)) {
        channel.destroy();
      }
    };

    socket.setTimeout(FORWARD_CONNECTION_TIMEOUT_MS);
    socket.once('timeout', () => socket.destroy());
    socket.once('error', (error) => {
      runtimeState.lastError = error.message;
    });
    socket.once('close', (hadError) => {
      // pipe() has ended the writable side, but ssh2 may still need a window update.
      // destroy() sends CHANNEL_CLOSE immediately and would discard those bytes.
      if (
        !hadError &&
        socket.readableEnded &&
        channel?.writableEnded &&
        !channel.writableFinished &&
        runtimeState.channels.has(channel)
      ) {
        channel.once('finish', release);
        return;
      }
      release();
    });

    return (opened) => {
      channel = opened;
      runtimeState.channels.add(opened);
      opened.once('close', () => {
        runtimeState.channels.delete(opened);
        if (socket.destroyed) {
          release();
        }
      });
      opened.once('error', (error: Error) => {
        runtimeState.lastError = error.message;
        socket.destroy();
        release();
      });
    };
  }

  private async listen(server: net.Server, host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  private async forwardIn(client: Client, host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      client.forwardIn(host, port, (error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  /**
   * Releases rule resources even when the SSH server can no longer acknowledge cancellation.
   *
   * @param runtimeState Runtime being stopped.
   * @param reason A broken transport cannot cancel its remote listener explicitly.
   * @returns Resolves after local sockets, channels and listeners have been released.
   */
  private async disposeRuntimeState(
    runtimeState: PortForwardRuntimeState,
    reason: 'stop' | 'transport-failure' = 'stop',
  ): Promise<void> {
    if (runtimeState.tcpConnectionListener) {
      runtimeState.client.off('tcp connection', runtimeState.tcpConnectionListener);
    }

    // Stop data flow immediately, even if the server is slow to acknowledge cancellation.
    for (const socket of runtimeState.localSockets) {
      socket.destroy();
    }
    runtimeState.localSockets.clear();

    for (const socket of runtimeState.remoteSockets) {
      socket.destroy();
    }
    runtimeState.remoteSockets.clear();

    for (const channel of runtimeState.channels) {
      channel.destroy();
    }
    runtimeState.channels.clear();
    runtimeState.activeConnectionCount = 0;

    const { boundHost, boundPort } = runtimeState;
    if (reason === 'stop' && boundHost && boundPort && !runtimeState.localServer) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Timed out waiting for remote listener cancellation.'));
            runtimeState.client.destroy();
          }, REMOTE_LISTENER_CANCEL_TIMEOUT_MS);
          runtimeState.client.unforwardIn(boundHost, boundPort, (error) => (error ? reject(error) : resolve()));
        });
      } catch (error: unknown) {
        console.warn('[port-forward] Failed to cancel the remote listener before closing SSH.', {
          ruleId: runtimeState.ruleId,
          error,
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (runtimeState.localServer) {
      await new Promise<void>((resolve) => {
        runtimeState.localServer?.close(() => resolve());
      });
      runtimeState.localServer = null;
    }

    runtimeState.client.end();
  }

  /**
   * Finalizes only the runtime that emitted the event. A stopped SSH client may
   * report a late error or close after the same rule has already restarted.
   *
   * @param runtimeState Runtime that received the SSH event.
   * @param message Failure reason to persist for this rule.
   * @returns Resolves after attempting cleanup and recording the failure.
   */
  private async handleUnexpectedClose(runtimeState: PortForwardRuntimeState, message: string): Promise<void> {
    const { ruleId } = runtimeState;
    if (this.activeRules.get(ruleId) !== runtimeState) {
      return;
    }

    try {
      runtimeState.lastError = message;
      this.activeRules.delete(ruleId);
      await this.disposeRuntimeState(runtimeState, 'transport-failure');
      if (this.activeRules.has(ruleId)) {
        return;
      }
      await this.getDbClient().portForwardRule.update({
        where: {
          id: ruleId,
        },
        data: {
          lastStoppedAt: new Date(),
          lastFailureMessage: message,
        },
      });
    } catch (error: unknown) {
      console.error('[port-forward] Failed to finalize an unexpectedly closed rule.', {
        ruleId,
        message,
        error,
      });
    }
  }

  private async persistStartFailure(ruleId: string, message: string): Promise<void> {
    await this.getDbClient().portForwardRule.update({
      where: {
        id: ruleId,
      },
      data: {
        lastFailureMessage: message,
      },
    });
  }

  private logStartFailure(
    rule: PortForwardRuleWithServer,
    requestId: string | undefined,
    message: string,
    proxyMetadata?: { mode: string; protocol: string },
  ): void {
    this.logAuditEvent({
      category: 'port-forward',
      action: 'start',
      outcome: 'failure',
      severity: 'warning',
      entityType: 'port-forward-rule',
      entityId: rule.id,
      requestId,
      metadata: {
        ...this.buildAuditMetadata(rule),
        reason: message,
        proxyMode: proxyMetadata?.mode,
        proxyProtocol: proxyMetadata?.protocol,
      },
    });
  }

  private buildAuditMetadata(rule: PortForwardRuleWithServer): Record<string, string | number | boolean | undefined> {
    return {
      name: rule.name,
      type: rule.type,
      serverId: rule.serverId,
      localBindHost: rule.localBindHost ?? undefined,
      localBindPort: rule.localBindPort ?? undefined,
      remoteBindHost: rule.remoteBindHost ?? undefined,
      remoteBindPort: rule.remoteBindPort ?? undefined,
      targetHost: rule.targetHost ?? undefined,
      targetPort: rule.targetPort ?? undefined,
    };
  }

  private resolveErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message.trim().length > 0) {
      return error.message;
    }

    return fallback;
  }

  private logAuditEvent(input: AuditEventInput): void {
    void this.auditEventService.logEvent({
      ...input,
      requestId: input.requestId ?? randomUUID(),
    });
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError, GatewayErrorCode, QQBot, type QQBotOptions } from '../src/index.js';
import type { EventTransport } from '../src/protocol/transport/types.js';
import { FAST_RETRY, OP, outcome, startFakeGateway, type FakeGateway } from './helpers/fake-gateway.js';

const msgSeqMock = vi.hoisted(() => {
  let counter = 0;
  return { resolveReplyMsgSeq: vi.fn(() => ++counter) };
});

vi.mock('../src/protocol/api/routes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/protocol/api/routes.js')>()),
  resolveReplyMsgSeq: msgSeqMock.resolveReplyMsgSeq,
}));

describe('QQBot construction', () => {
  it('throws when appId is missing', () => {
    expect(() => new QQBot({ appId: '', appSecret: 'x' })).toThrow(/appId/);
  });

  it('throws when appSecret is missing', () => {
    expect(() => new QQBot({ appId: 'x', appSecret: '' })).toThrow(/appSecret/);
  });

  it('exposes the protocol-layer primitives', () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    expect(bot.tokenManager).toBeDefined();
    expect(bot.apiClient).toBeDefined();
    expect(bot.messageApi).toBeDefined();
    expect(bot.mediaApi).toBeDefined();
    expect(bot.chunkedMediaApi).toBeDefined();
  });

  it('returns a chainable on() handle', () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    const handle = bot.on('ready', () => {});
    expect(handle).toBe(bot);
  });

  it('rejects sendTyping for non-c2c targets', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    await expect(
      bot.sendTyping({ scope: 'group', targetId: 'g1' }),
    ).rejects.toThrow(/c2c/i);
  });

  it('rejects openStream for non-c2c targets', () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    expect(() =>
      bot.openStream({ target: { scope: 'group', targetId: 'g1', msgId: 'm1' } }),
    ).toThrow(/c2c/i);
  });

  it('rejects openStream when msgId is missing', () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    expect(() =>
      bot.openStream({ target: { scope: 'c2c', targetId: 'u1' } }),
    ).toThrow(/msgId/i);
  });

  it('rejects an invalid reconnect policy at construction', () => {
    expect(() => new QQBot({ appId: 'app', appSecret: 'secret', reconnect: { maxAttempts: -1 } }))
      .toThrow(RangeError);
  });
});

describe('QQBot lifecycle', () => {
  let gw: FakeGateway;
  const bots: QQBot[] = [];

  function createBot(overrides: Partial<QQBotOptions> = {}) {
    const bot = new QQBot({ appId: 'test', appSecret: 'test', reconnect: FAST_RETRY, ...overrides });
    vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('test-token');
    vi.spyOn(bot.messageApi, 'getGatewayUrl').mockImplementation(async () => gw.url);
    bots.push(bot);
    return bot;
  }

  beforeEach(async () => {
    gw = await startFakeGateway();
  });

  afterEach(async () => {
    for (const bot of bots.splice(0)) bot.stop();
    await gw.close();
    vi.restoreAllMocks();
  });

  it('does not start a transport or token refresher after stop during initialization', async () => {
    const bot = createBot();
    let release!: (value: string) => void;
    vi.mocked(bot.tokenManager.getAccessToken).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const run = outcome(bot.start());

    bot.stop();
    release('test-token');

    await vi.waitFor(() => expect(run.status).toBe('resolved'));
    expect(bot.messageApi.getGatewayUrl).not.toHaveBeenCalled();
    expect(bot.tokenManager.isBackgroundRefreshRunning()).toBe(false);
  });

  it('rejects with a typed fatal error, forwards the disconnect, and can restart', async () => {
    const bot = createBot();
    const onReady = vi.fn();
    const onDisconnected = vi.fn();
    bot.on('ready', onReady).on('disconnected', onDisconnected);
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());

    gw.sockets[0].close(4914, 'offline');

    await vi.waitFor(() => expect(run.status).toBe('rejected'));
    expect(run.error).toBeInstanceOf(GatewayError);
    expect(run.error).toMatchObject({ code: GatewayErrorCode.FATAL_CLOSE, closeCode: 4914 });
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith({ code: 4914, reason: 'offline', willReconnect: false });
    expect(bot.tokenManager.isBackgroundRefreshRunning()).toBe(false);

    const restarted = outcome(bot.start());
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(2));
    bot.stop();
    await vi.waitFor(() => expect(restarted.status).toBe('resolved'));
  });

  it('allows start() immediately after a synchronous stop() without the old run tearing down the new one', async () => {
    const bot = createBot();
    const onReady = vi.fn();
    bot.on('ready', onReady);
    const first = outcome(bot.start());
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());

    bot.stop();
    const second = outcome(bot.start());

    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(2));
    expect(first.status).toBe('resolved');
    expect(second.status).toBe('pending');
    expect(bot.tokenManager.isBackgroundRefreshRunning('test')).toBe(true);

    bot.stop();
    await vi.waitFor(() => expect(second.status).toBe('resolved'));
    expect(bot.tokenManager.isBackgroundRefreshRunning()).toBe(false);
  });

  it('exposes the transport connection state across the lifecycle', async () => {
    const bot = createBot();
    expect(bot.connectionState).toBe('idle');

    const run = outcome(bot.start());
    expect(bot.connectionState).toBe('connecting');
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    gw.sockets[0].close(4914, 'offline');
    await vi.waitFor(() => expect(run.status).toBe('rejected'));
    expect(bot.connectionState).toBe('disconnected');

    const restarted = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));
    bot.stop();
    await vi.waitFor(() => expect(restarted.status).toBe('resolved'));
    expect(bot.connectionState).toBe('idle');
  });

  it('reports disconnected when startup fails', async () => {
    const bot = createBot();
    vi.mocked(bot.messageApi.getGatewayUrl).mockRejectedValue(new Error('gateway lookup failed'));
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(run.status).toBe('rejected'));
    expect(bot.connectionState).toBe('disconnected');
  });

  it('emits connection transitions without duplicates', async () => {
    const bot = createBot();
    const transitions: string[] = [];
    bot.on('connection', (state, previous) => { transitions.push(`${previous}->${state}`); });
    expect(bot.connectionState).toBe('idle');

    const run = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));
    expect(transitions).toEqual(['idle->connecting', 'connecting->connected']);

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
    expect(transitions.at(-1)).toBe('connected->idle');
    expect(bot.connectionState).toBe('idle');
  });

  it('reports resuming while a reconnect recovers the session', async () => {
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 100_000 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
        if (op === OP.RESUME) {
          setTimeout(() => {
            ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'RESUMED', s: 2, d: {} }));
          }, 100);
        }
      });
    };
    const bot = createBot();
    const states: string[] = [];
    bot.on('connection', (state) => { states.push(state); });
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    gw.sockets[0]?.terminate();
    await vi.waitFor(() => expect(states).toContain('resuming'));
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('falls back from resuming to connecting when RESUME is rejected', async () => {
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 100_000 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
        if (op === OP.RESUME) {
          ws.send(JSON.stringify({ op: OP.INVALID_SESSION, d: false }));
        }
      });
    };
    const bot = createBot();
    const states: string[] = [];
    bot.on('connection', (state) => { states.push(state); });
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    gw.sockets[0]?.terminate();
    await vi.waitFor(() => expect(states).toContain('resuming'));
    // RESUME 被拒（session 失效）→ 重新 IDENTIFY：状态回到 connecting，READY 后再次 connected。
    // INVALID_SESSION 的重连退避为 3s，waitFor 放宽到 5s
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'), { timeout: 5000 });
    const resumingAt = states.lastIndexOf('resuming');
    expect(states.indexOf('connecting', resumingAt)).toBeGreaterThan(resumingAt);

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('resumes after a missed heartbeat ACK triggers the 4009 reconnect', async () => {
    let beats = 0;
    const ops: number[] = [];
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 10 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        ops.push(op);
        if (op === OP.HEARTBEAT) {
          beats += 1;
          return; // 不回 ACK：触发僵尸连接检测
        }
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
        if (op === OP.RESUME) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'RESUMED', s: 2, d: {} }));
        }
      });
    };
    const bot = createBot();
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(beats).toBeGreaterThanOrEqual(2));
    // 4009 保留 session：重连事件流应从 seq 处 RESUME，而不是 IDENTIFY 新会话
    await vi.waitFor(() => expect(gw.sockets.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(ops).toContain(OP.RESUME));
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('resumes after a server-requested 4009 reconnect', async () => {
    const ops: number[] = [];
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 100_000 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        ops.push(op);
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
        if (op === OP.RESUME) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'RESUMED', s: 2, d: {} }));
        }
      });
    };
    const bot = createBot();
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    // 服务端主动请求重连（连接时长到期 / 负载转移）：session 保留，可无损恢复
    gw.sockets[0]?.close(4009, 'max connect timeout');
    await vi.waitFor(() => expect(gw.sockets.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(ops).toContain(OP.RESUME));
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('re-identifies after 4006 invalid session', async () => {
    const ops: number[] = [];
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 100_000 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        ops.push(op);
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
        if (op === OP.RESUME) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'RESUMED', s: 2, d: {} }));
        }
      });
    };
    const bot = createBot();
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));

    // 4006 表示 session 确实失效：必须清 session，重连走 IDENTIFY
    gw.sockets[0]?.close(4006, 'invalid session');
    await vi.waitFor(() => expect(gw.sockets.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(bot.connectionState).toBe('connected'));
    expect(ops).not.toContain(OP.RESUME);
    expect(ops.filter(op => op === OP.IDENTIFY).length).toBeGreaterThanOrEqual(2);

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('measures heartbeat latency and marks the last ACK', async () => {
    gw.onConnection = (ws) => {
      ws.send(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 10 } }));
      ws.on('message', (data) => {
        const { op } = JSON.parse(data.toString()) as { op: number };
        if (op === OP.HEARTBEAT) ws.send(JSON.stringify({ op: OP.HEARTBEAT_ACK }));
        if (op === OP.IDENTIFY) {
          ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 's1' } }));
        }
      });
    };
    const bot = createBot();
    expect(bot.ping).toBe(-1);
    const run = outcome(bot.start());

    await vi.waitFor(() => expect(bot.ping).toBeGreaterThanOrEqual(0));
    expect(bot.lastHeartbeatAt).toBeTypeOf('number');

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });

  it('stops a custom transport when the bot stops', async () => {
    let resolveStart!: () => void;
    const transport: EventTransport = {
      start: vi.fn(() => new Promise<void>((resolve) => { resolveStart = resolve; })),
      stop: vi.fn(() => resolveStart()),
    };
    const bot = createBot({ transport });
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());

    bot.stop();

    await vi.waitFor(() => expect(run.status).toBe('resolved'));
    expect(transport.stop).toHaveBeenCalledOnce();
  });

  it('exposes the outer packet id on interaction and raw contexts, with a prefixed fallback', async () => {
    const bot = createBot();
    const onInteraction = vi.fn();
    const onRawEvent = vi.fn();
    bot.on('interaction', onInteraction).on('rawEvent', onRawEvent);
    const run = outcome(bot.start());
    await vi.waitFor(() => expect(gw.sockets.length).toBe(1));

    const ws = gw.sockets[0];
    ws.send(JSON.stringify({ op: OP.DISPATCH, id: 'INTERACTION_CREATE:i1', t: 'INTERACTION_CREATE', s: 2, d: { id: 'i1', type: 11, group_openid: 'g9', data: {} } }));
    ws.send(JSON.stringify({ op: OP.DISPATCH, id: '', t: 'INTERACTION_CREATE', s: 3, d: { id: 'i2', type: 11, user_openid: 'u9', data: {} } }));
    ws.send(JSON.stringify({ op: OP.DISPATCH, id: 'INTERACTION_CREATE:i3', t: 'INTERACTION_CREATE', s: 4, d: { id: 'i3', type: 11, guild_id: 'gd1', channel_id: 'ch1', data: {} } }));
    ws.send(JSON.stringify({ op: OP.DISPATCH, id: 'FRIEND_ADD:u1', t: 'FRIEND_ADD', s: 5, d: { openid: 'u1' } }));
    ws.send(JSON.stringify({ op: OP.DISPATCH, t: 'GROUP_MEMBER_ADD', s: 6, d: { group_openid: 'g1' } }));

    await vi.waitFor(() => expect(onInteraction).toHaveBeenCalledTimes(3));
    const interactionCtxs = onInteraction.mock.calls.map((call) => call[0]);
    expect(interactionCtxs.map((ctx) => ctx.eventId)).toEqual(['INTERACTION_CREATE:i1', 'INTERACTION_CREATE:i2', 'INTERACTION_CREATE:i3']);
    expect(interactionCtxs.map((ctx) => ctx.replyTarget)).toEqual([
      { scope: 'group', targetId: 'g9', eventId: 'INTERACTION_CREATE:i1' },
      { scope: 'c2c', targetId: 'u9', eventId: 'INTERACTION_CREATE:i2' },
      undefined,
    ]);
    expect(interactionCtxs[0]?.event).toMatchObject({ id: 'i1' });

    await vi.waitFor(() => expect(onRawEvent).toHaveBeenCalledTimes(2));
    expect(onRawEvent.mock.calls.map((call) => (call[0] as { eventId: string }).eventId))
      .toEqual(['FRIEND_ADD:u1', '']);

    bot.stop();
    await vi.waitFor(() => expect(run.status).toBe('resolved'));
  });
});

describe('QQBot passive replies by event', () => {
  function createBot() {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
    vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('test-token');
    vi.spyOn(bot.apiClient, 'request').mockResolvedValue({ id: 'sent' });
    return bot;
  }

  function sentBodies(bot: QQBot): Record<string, unknown>[] {
    return vi.mocked(bot.apiClient.request).mock.calls.map((call) => call[3] as Record<string, unknown>);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    msgSeqMock.resolveReplyMsgSeq.mockClear();
  });

  it('treats a target with only eventId as a passive reply, not a proactive push', async () => {
    const bot = createBot();
    const sendProactive = vi.spyOn(bot.messageApi, 'sendProactiveMessage');

    await bot.sendText({ scope: 'c2c', targetId: 'u1', eventId: 'INTERACTION_CREATE:e1' }, 'hi');

    expect(sendProactive).not.toHaveBeenCalled();
    const bodies = sentBodies(bot);
    expect(bodies[0]).toMatchObject({ event_id: 'INTERACTION_CREATE:e1' });
    expect(typeof bodies[0]?.msg_seq).toBe('number');
    expect(bodies[0]).not.toHaveProperty('msg_id');
    expect(msgSeqMock.resolveReplyMsgSeq).toHaveBeenCalledWith(undefined, 'INTERACTION_CREATE:e1');
  });

  it('advances msg_seq across replies bound to the same event', async () => {
    const bot = createBot();
    const target = { scope: 'c2c' as const, targetId: 'u1', eventId: 'INTERACTION_CREATE:e1' };

    await bot.sendText(target, 'one');
    await bot.sendText(target, 'two');
    await bot.send({ target, content: 'three' });
    await bot.send({ target, content: 'four', msgType: 2, markdown: { content: 'four' } });

    const seqs = sentBodies(bot).map((body) => body.msg_seq as number);
    expect(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])).toBe(true);
    expect(sentBodies(bot).every((body) => body.event_id === 'INTERACTION_CREATE:e1')).toBe(true);
  });

  it('leaves proactive pushes without event_id and without a msg_seq lookup', async () => {
    const bot = createBot();

    await bot.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi');

    expect(sentBodies(bot)[0]).not.toHaveProperty('event_id');
    expect(msgSeqMock.resolveReplyMsgSeq).not.toHaveBeenCalled();
  });

  it('drops event_id when the target also carries msgId', async () => {
    const bot = createBot();
    const target = { scope: 'c2c' as const, targetId: 'u1', msgId: 'm1', eventId: 'INTERACTION_CREATE:e1' };

    await bot.sendText(target, 'via sendMessage');
    await bot.send({ target, content: 'via sendRaw' });
    await bot.sendChannelMessage('ch1', 'via channel', { msgId: 'm1', eventId: 'e1' });

    for (const body of sentBodies(bot)) {
      expect(body.msg_id).toBe('m1');
      expect(body).not.toHaveProperty('event_id');
    }
  });
});

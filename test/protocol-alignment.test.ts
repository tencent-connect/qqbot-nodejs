import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  GatewayError,
  GatewayErrorCode,
  isApiError,
  isGatewayError,
  isAbortError,
  isTimeoutError,
  MediaFileType,
  MsgType,
  QQBot,
} from '../src/index.js'

function createBot() {
  const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
  vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
  vi.spyOn(bot.apiClient, 'request').mockResolvedValue({ id: 'sent', timestamp: '1' })
  return bot
}

function createRawBot() {
  const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
  vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
  return bot
}

function bodies(bot: QQBot): Record<string, unknown>[] {
  return vi.mocked(bot.apiClient.request).mock.calls.map(call => call[3] as Record<string, unknown>)
}

afterEach(() => vi.restoreAllMocks())

describe('message protocol alignment', () => {
  it('sends card and suggest_prompt through the high-level send API', async () => {
    const bot = createBot()
    await bot.send({
      target: { scope: 'c2c', targetId: 'u1' },
      msgType: MsgType.CARD,
      card: { type: 'tuwen', content: { title: 't' } },
      suggestPrompt: [{ text: 'hello' }],
    })
    expect(bodies(bot)[0]).toMatchObject({
      msg_type: 8,
      card: { type: 'tuwen', content: { title: 't' } },
      suggest_prompt: [{ text: 'hello' }],
    })
  })

  it('supports the keyboard template short form', async () => {
    const bot = createBot()
    await bot.send({ target: { scope: 'c2c', targetId: 'u1' }, content: 'hi', keyboard: { id: '1070001' } })
    expect(bodies(bot)[0]?.keyboard).toEqual({ id: '1070001' })
  })

  it('keeps sendRawBody exact and does not inject msg_seq', async () => {
    const bot = createBot()
    await bot.messageApi.sendRawBody('c2c', 'u1', bot.getCredentials(), { msg_type: 0, content: 'x' })
    expect(bodies(bot)[0]).toEqual({ msg_type: 0, content: 'x' })
  })

  it('auto-detects input_notify and card msg_type in the legacy raw helper', async () => {
    const bot = createBot()
    await bot.messageApi.sendRaw('c2c', 'u1', bot.getCredentials(), { input_notify: { input_type: 1 } })
    await bot.messageApi.sendRaw('c2c', 'u1', bot.getCredentials(), { card: { type: 'tuwen' } })
    expect(bodies(bot)[0]?.msg_type).toBe(6)
    expect(bodies(bot)[1]?.msg_type).toBe(8)
  })

  it('keeps wakeup compatible with passive ids', async () => {
    const bot = createBot()
    await bot.sendWakeup({ scope: 'c2c', targetId: 'u1', msgId: 'm1', eventId: 'e1' }, 'hi')
    expect(bodies(bot)[0]).toMatchObject({ is_wakeup: true })
    expect(bodies(bot)[0]).not.toHaveProperty('msg_id')
    expect(bodies(bot)[0]).not.toHaveProperty('event_id')
  })

  it('sends wakeup without passive ids', async () => {
    const bot = createBot()
    await bot.sendWakeup({ scope: 'c2c', targetId: 'u1' }, 'hi')
    expect(bodies(bot)[0]).toMatchObject({ is_wakeup: true })
    expect(bodies(bot)[0]).not.toHaveProperty('msg_id')
    expect(bodies(bot)[0]).not.toHaveProperty('event_id')
  })
})

describe('operation cancellation', () => {
  it('passes signal and timeout through sendText', async () => {
    const bot = createBot()
    const controller = new AbortController()
    await bot.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi', { signal: controller.signal, timeoutMs: 1234 })
    expect(vi.mocked(bot.apiClient.request).mock.calls[0]?.[4]).toMatchObject({
      signal: controller.signal,
      timeoutMs: 1234,
    })
  })

  it('passes signal and timeout through sendRawMessage', async () => {
    const bot = createBot()
    const controller = new AbortController()
    await bot.sendRawMessage(
      { scope: 'c2c', targetId: 'u1' },
      { msg_type: 0, content: 'x' },
      { signal: controller.signal, timeoutMs: 4321 },
    )
    expect(vi.mocked(bot.apiClient.request).mock.calls[0]?.[4]).toMatchObject({
      signal: controller.signal,
      timeoutMs: 4321,
    })
  })

  it('passes signal and timeout through media upload', async () => {
    const bot = createBot()
    const controller = new AbortController()
    const upload = vi.spyOn(bot.mediaApi, 'uploadMedia').mockResolvedValue({
      file_uuid: '',
      file_info: 'file',
      ttl: 0,
    })
    await bot.uploadMedia({
      target: { scope: 'c2c', targetId: 'u1' },
      fileType: MediaFileType.IMAGE,
      buffer: Buffer.from('abc'),
      signal: controller.signal,
      timeoutMs: 999,
    })
    expect(upload.mock.calls[0]?.[4]).toMatchObject({ signal: controller.signal, timeoutMs: 999 })
  })

  it('passes signal and timeout through a stream session frame', async () => {
    const bot = createBot()
    const controller = new AbortController()
    const sendStream = vi.spyOn(bot.messageApi, 'sendC2CStreamMessage').mockResolvedValue({ id: 's', timestamp: '1' })
    const session = bot.openStream({
      target: { scope: 'c2c', targetId: 'u1', msgId: 'm1' },
      signal: controller.signal,
      timeoutMs: 777,
    })
    await session.update('hello')
    expect(sendStream.mock.calls[0]?.[3]).toMatchObject({ timeoutMs: 777 })
    expect(sendStream.mock.calls[0]?.[3]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('rejects invalid timeout values before issuing a request', async () => {
    const bot = createRawBot()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(
      bot.apiClient.request('token', 'GET', '/v2/users/u1/messages', undefined, { timeoutMs: -1 }),
    ).rejects.toThrow(RangeError)
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('marks caller aborts and timeouts with a distinct reason', async () => {
    const bot = createRawBot()
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal!
      const abort = () => reject(new DOMException('aborted', 'AbortError'))
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }))
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    controller.abort()
    await expect(
      bot.apiClient.request('token', 'GET', '/v2/users/u1/messages', undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ reason: 'aborted' })

    vi.useFakeTimers()
    const timeoutOutcome = bot.apiClient
      .request('token', 'GET', '/v2/users/u1/messages', undefined, { timeoutMs: 10 })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10)
    expect(await timeoutOutcome).toMatchObject({ reason: 'timeout' })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps the timeout active while reading the response body', async () => {
    const bot = createRawBot()
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve({
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      arrayBuffer: () => new Promise<ArrayBuffer>((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()

    const outcome = bot.apiClient
      .request('token', 'GET', '/v2/users/u1/messages', undefined, { timeoutMs: 10 })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10)

    expect(await outcome).toMatchObject({ reason: 'timeout' })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})

describe('error guards', () => {
  it('recognizes structured SDK errors across module copies', () => {
    expect(isApiError(new ApiError('boom', 500, '/x', 1, 'detail'))).toBe(true)
    expect(isApiError(new Error('boom'))).toBe(false)
    expect(isApiError({ name: 'ApiError', httpStatus: 400, path: '/x' })).toBe(false)
    expect(isAbortError(new ApiError('aborted', 0, '/x', undefined, undefined, 'aborted'))).toBe(true)
    expect(isTimeoutError(new ApiError('timeout', 0, '/x', undefined, undefined, 'timeout'))).toBe(true)
    expect(isAbortError(new ApiError('timeout', 0, '/x', undefined, undefined, 'timeout'))).toBe(false)
    expect(isGatewayError(new GatewayError('fatal', GatewayErrorCode.FATAL_CLOSE, 4914))).toBe(true)
    expect(isGatewayError(new Error('fatal'))).toBe(false)
  })
})

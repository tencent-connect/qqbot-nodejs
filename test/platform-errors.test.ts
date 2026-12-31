import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/protocol/api/api-client.js'
import { MediaApi } from '../src/protocol/api/media.js'
import { ChunkedMediaApi, setCOSTransportForTests } from '../src/protocol/api/media-chunked.js'
import {
  INTERNAL_COMPLETE_UPLOAD_RETRY_POLICY,
  INTERNAL_PART_FINISH_RETRY_POLICY,
  INTERNAL_UPLOAD_RETRY_POLICY,
  buildPartFinishPersistentPolicy,
  withRetry,
} from '../src/protocol/api/retry.js'
import {
  describePlatformError,
  isPlatformErrorCode,
  isRateLimitError,
  normalizeBizCode,
  shouldRetryOperation,
} from '../src/protocol/api/platform-errors.js'
import { TokenManager } from '../src/protocol/api/token.js'
import { parseRetryAfterMs } from '../src/protocol/api/http-transport.js'
import { StreamSession } from '../src/streaming.js'
import { ApiError, MediaFileType, QQBot } from '../src/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('platform error registry', () => {
  it('normalizes legacy codes and classifies categories', () => {
    const error = new ApiError('rate limited', 429, '/messages', 50002)
    expect(describePlatformError(error)).toEqual({ code: 40113004, category: 'rate-limit', retry: 'never' })
    expect(isPlatformErrorCode(error, 40113004, 50002)).toBe(true)
    expect(isPlatformErrorCode(error, 40054005)).toBe(false)
  })

  it('distinguishes rate limiting from retryability', () => {
    const dailyLimit = new ApiError('daily limit', 429, '/messages', 40034145)
    expect(isRateLimitError(dailyLimit)).toBe(true)
    expect(shouldRetryOperation(dailyLimit, { idempotent: true, retryOnTimeout: false })).toBe(false)

    const transient = new ApiError('busy', 429, '/messages', 50000001)
    expect(isRateLimitError(transient)).toBe(true)
    expect(shouldRetryOperation(transient, { idempotent: true, retryOnTimeout: false })).toBe(true)
  })

  it('never retries non-idempotent operations or caller aborts', () => {
    const error = new ApiError('rate limited', 429, '/messages')
    expect(shouldRetryOperation(error, { idempotent: false, retryOnTimeout: true })).toBe(false)

    const aborted = new ApiError('aborted', 0, '/messages', undefined, undefined, 'aborted')
    expect(shouldRetryOperation(aborted, { idempotent: true, retryOnTimeout: true })).toBe(false)
  })

  it('applies timeout policy only when requested', () => {
    const timeout = new ApiError('timeout', 0, '/messages', undefined, undefined, 'timeout')
    expect(shouldRetryOperation(timeout, { idempotent: true, retryOnTimeout: false })).toBe(false)
    expect(shouldRetryOperation(timeout, { idempotent: true, retryOnTimeout: true })).toBe(true)
  })

  it('normalizes numeric string business codes', () => {
    expect(normalizeBizCode('100001')).toBe(100001)
    expect(normalizeBizCode(40054005)).toBe(40054005)
    expect(normalizeBizCode('not-a-code')).toBeUndefined()
    expect(normalizeBizCode(null)).toBeUndefined()
  })

  it('supports cause, retryAfterMs and traceId on ApiError', () => {
    const cause = new Error('root')
    const error = new ApiError('boom', 500, '/x', 1, 'detail', undefined, {
      cause,
      retryAfterMs: 2500,
      traceId: 'trace-1',
    })
    expect(error.cause).toBe(cause)
    expect(error.retryAfterMs).toBe(2500)
    expect(error.traceId).toBe('trace-1')
  })
})

describe('ApiClient response handling', () => {
  function mockResponse(status: number, body: string, contentType = 'application/json') {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body || null, {
      status,
      headers: { 'content-type': contentType },
    })))
  }

  it('treats 204 and empty 200 as success for responseType none', async () => {
    const client = new ApiClient()
    mockResponse(204, '')
    await expect(client.request('token', 'DELETE', '/v2/users/u1/messages/m1', undefined, { responseType: 'none' }))
      .resolves.toBeUndefined()

    mockResponse(200, '')
    await expect(client.request('token', 'DELETE', '/v2/users/u1/messages/m1', undefined, { responseType: 'none' }))
      .resolves.toBeUndefined()
  })

  it('still rejects HTML interception pages with responseType none', async () => {
    const client = new ApiClient()
    mockResponse(200, '<html>blocked</html>', 'text/html')
    await expect(client.request('token', 'DELETE', '/v2/users/u1/messages/m1', undefined, { responseType: 'none' }))
      .rejects.toBeInstanceOf(ApiError)
  })

  it('rejects an empty JSON response that is expected to carry data', async () => {
    const client = new ApiClient()
    mockResponse(200, '')
    await expect(client.request('token', 'POST', '/v2/users/u1/files', {}))
      .rejects.toMatchObject({ httpStatus: 200 })
  })

  it('normalizes string business codes and preserves traceId', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: '100001', message: 'limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'x-tps-trace-id': 'trace-2', 'retry-after': '2' },
    })))

    const error = await client.request('token', 'POST', '/v2/users/u1/messages', {}).catch((e: unknown) => e)
    expect(error).toMatchObject({ bizCode: 100001, traceId: 'trace-2', retryAfterMs: 2000 })
  })

  it('rejects timeoutMs above the Node setTimeout limit', async () => {
    const client = new ApiClient()
    await expect(client.request('token', 'GET', '/v2/users/u1/messages', undefined, { timeoutMs: 2_147_483_648 }))
      .rejects.toThrow(RangeError)
  })

  it('preserves status and traceId when the response body read fails', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      headers: new Headers({ 'x-tps-trace-id': 'trace-3' }),
      arrayBuffer: async () => { throw new Error('socket closed') },
    } as unknown as Response)))

    const error = await client.request('token', 'GET', '/v2/users/u1/messages').catch((e: unknown) => e)
    expect(error).toMatchObject({ httpStatus: 200, traceId: 'trace-3', reason: 'network' })
  })

  it('redacts access_token and presigned_url in debug response logs', async () => {
    const debug = vi.fn()
    const client = new ApiClient({ logger: { info: () => {}, error: () => {}, debug } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      access_token: 'secret-token',
      presigned_url: 'https://example.com/signed?sig=secret',
      preview_url: 'https://example.com/preview?sig=secret',
    }), { status: 200, headers: { 'content-type': 'application/json' } })))

    await client.request('token', 'POST', '/v2/media-images/prepare', {})
    const logged = debug.mock.calls.map((call) => String(call[0])).join('\n')
    expect(logged).not.toContain('secret-token')
    expect(logged).not.toContain('sig=secret')
    expect(logged).toContain('"access_token":"***"')
    expect(logged).toContain('"preview_url":"***"')
  })
})

describe('TokenManager error classification', () => {
  it('raises an ApiError with bizCode for HTTP 200 code 100001', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 100001, message: 'rate limited' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))

    const manager = new TokenManager()
    const error = await manager.getAccessToken('app', 'secret').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ httpStatus: 200, bizCode: 100001 })
    expect(isRateLimitError(error)).toBe(true)
  })

  it('lets a caller time out its own wait without cancelling the shared request', async () => {
    let release!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))

    const manager = new TokenManager()
    const first = manager.getAccessToken('app', 'secret', { timeoutMs: 10 }).catch((e: unknown) => e)
    expect(await first).toMatchObject({ reason: 'timeout' })

    release(new Response(JSON.stringify({ access_token: 'shared-token', expires_in: 7200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    await expect(manager.getAccessToken('app', 'secret')).resolves.toBe('shared-token')
  })

  it('lets a caller abort its own wait without cancelling the shared request', async () => {
    let release!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))

    const manager = new TokenManager()
    const controller = new AbortController()
    const first = manager.getAccessToken('app', 'secret', { signal: controller.signal }).catch((e: unknown) => e)
    controller.abort()
    expect(await first).toMatchObject({ reason: 'aborted' })

    release(new Response(JSON.stringify({ access_token: 'shared-token', expires_in: 7200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    await expect(manager.getAccessToken('app', 'secret')).resolves.toBe('shared-token')
  })
})

describe('presigned PUT error path', () => {
  it('does not leak the presigned URL through ApiError.path', async () => {
    const { MediaImageApi } = await import('../src/protocol/api/media-images.js')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', {
      status: 403,
      headers: { 'content-type': 'text/plain' },
    })))
    const api = new MediaImageApi({} as never, { getAccessToken: async () => 'token' } as never)

    const error = await api.put('https://example.com/signed?sig=secret', Buffer.from('abc'), 'image/png').catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).path).toBe('/media-images/put')
    expect((error as ApiError).path).not.toContain('sig=secret')
  })
})

describe('delete-style operations', () => {
  it('passes responseType none to the transport', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
    const request = vi.spyOn(bot.apiClient, 'request').mockResolvedValue(undefined)

    await bot.messageApi.recallMessage('c2c', 'u1', 'm1', bot.getCredentials())
    expect(request.mock.calls[0]?.[4]).toMatchObject({ responseType: 'none' })
  })
})

describe('structured retry policies', () => {
  it('does not retry 4xx or daily-limit 429, but retries transient 5xx', () => {
    const shouldRetry = INTERNAL_COMPLETE_UPLOAD_RETRY_POLICY.shouldRetry!
    expect(shouldRetry(new ApiError('bad request', 400, '/complete', 40034032), 0)).toBe(false)
    expect(shouldRetry(new ApiError('daily limit', 429, '/complete', 40034145), 0)).toBe(false)
    expect(shouldRetry(new ApiError('server error', 500, '/complete'), 0)).toBe(true)
  })

  it('does not let a path containing 400 suppress a 500 retry', async () => {
    let calls = 0
    const result = await withRetry(async () => {
      calls++
      if (calls === 1) throw new ApiError('server error', 500, '/v2/users/u400/messages')
      return 'ok'
    }, {
      maxRetries: 1,
      baseDelayMs: 1,
      backoff: 'fixed',
      shouldRetry: (error) => shouldRetryOperation(error, { idempotent: true, retryOnTimeout: false }),
    })
    expect(result).toBe('ok')
    expect(calls).toBe(2)
  })

  it('rejects with an aborted ApiError when cancelled during backoff', async () => {
    const controller = new AbortController()
    const outcome = withRetry(async () => {
      throw new ApiError('network', 0, '/v2/users/u1/messages', undefined, undefined, 'network')
    }, {
      maxRetries: 1,
      baseDelayMs: 10_000,
      backoff: 'fixed',
      shouldRetry: () => true,
    }, undefined, undefined, controller.signal).catch((error: unknown) => error)

    setTimeout(() => controller.abort(), 10)
    const error = await outcome
    expect(error).toMatchObject({ reason: 'aborted', path: '/v2/users/u1/messages' })
  })

  it('stops when Retry-After exceeds maxDelayMs', async () => {
    const rateLimited = new ApiError('rate limited', 429, '/v2/users/u1/messages', undefined, undefined, undefined, {
      retryAfterMs: 60_000,
    })
    const error = await withRetry(async () => { throw rateLimited }, {
      maxRetries: 1,
      baseDelayMs: 1,
      backoff: 'fixed',
      maxDelayMs: 1000,
      respectRetryAfter: true,
      shouldRetry: () => true,
    }).catch((e: unknown) => e)
    expect(error).toBe(rateLimited)
  })

  it('tolerates a few transient errors during persistent retry', async () => {
    let calls = 0
    const error = await withRetry(async () => {
      calls++
      if (calls === 1) throw new ApiError('retry later', 400, '/part_finish', 40093001)
      throw new ApiError('server error', 500, '/part_finish')
    }, { maxRetries: 0, baseDelayMs: 1, backoff: 'fixed' }, {
      timeoutMs: 1000,
      intervalMs: 1,
      maxTransientErrors: 3,
      shouldPersistRetry: (e) => e instanceof ApiError && e.bizCode === 40093001,
    }).catch((e: unknown) => e)

    expect(calls).toBe(5)
    expect(error).toMatchObject({ httpStatus: 500 })
  })
})

describe('stream rate-limit retry', () => {
  it('retries 50002/40113004 and 429, but not daily-limit 429', () => {
    const api = { sendC2CStreamMessage: async () => ({ id: 'x' }) } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    const check = (error: unknown) => (session as unknown as { isRateLimitError: (e: unknown) => boolean }).isRateLimitError(error)

    expect(check(new ApiError('slow down', 400, '/stream', 50002))).toBe(true)
    expect(check(new ApiError('rate limited', 429, '/stream'))).toBe(true)
    expect(check(new ApiError('daily limit', 429, '/stream', 40034145))).toBe(false)
  })

  it('cancels a pending throttled update when the signal aborts', async () => {
    const controller = new AbortController()
    const api = { sendC2CStreamMessage: vi.fn(async () => ({ id: 'x' })) } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
      signal: controller.signal,
    })

    await session.update('hello')
    await session.update('hello again')
    controller.abort()
    await expect(session.update('next')).rejects.toMatchObject({ reason: 'aborted' })
    expect(api.sendC2CStreamMessage).toHaveBeenCalledTimes(1)
  })

  it('cancels a rate-limit backoff when the signal aborts', async () => {
    const controller = new AbortController()
    const api = {
      sendC2CStreamMessage: vi.fn(async () => {
        throw new ApiError('rate limited', 429, '/stream')
      }),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
      signal: controller.signal,
    })

    const outcome = session.update('hello').catch((error: unknown) => error)
    setTimeout(() => controller.abort(), 10)
    expect(await outcome).toMatchObject({ reason: 'aborted' })
  })
})

describe('upload cache and srvSendMsg', () => {
  it('does not read the upload cache when srvSendMsg is true', async () => {
    const cache = {
      computeHash: () => 'hash',
      get: vi.fn(() => 'cached-file-info'),
      set: vi.fn(),
    }
    const client = { request: vi.fn(async () => ({ file_uuid: 'f', file_info: 'new', ttl: 100 })) }
    const tokenManager = { getAccessToken: async () => 'token' }
    const media = new MediaApi(client as never, tokenManager as never, { uploadCache: cache })

    const result = await media.uploadMedia('c2c', 'u1', MediaFileType.IMAGE, { appId: 'a', clientSecret: 's' }, {
      fileData: 'abc',
      srvSendMsg: true,
    })

    expect(cache.get).not.toHaveBeenCalled()
    expect(result.file_info).toBe('new')
  })
})


describe('gateway token cancellation', () => {
  it('passes operation options to token and gateway URL requests', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    const controller = new AbortController()
    const token = vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
    const request = vi.spyOn(bot.apiClient, 'request').mockResolvedValue({ url: 'wss://gateway' })

    await bot.messageApi.getGatewayUrl(bot.getCredentials(), { signal: controller.signal, timeoutMs: 1234 })

    expect(token).toHaveBeenCalledWith('app', 'secret', { signal: controller.signal, timeoutMs: 1234 })
    expect(request.mock.calls[0]?.[4]).toMatchObject({ signal: controller.signal, timeoutMs: 1234 })
  })
})

describe('TokenManager timeout validation', () => {
  it('rejects an invalid timeout even on a cache hit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'token', expires_in: 7200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
    const manager = new TokenManager()
    await manager.getAccessToken('app', 'secret')
    await expect(manager.getAccessToken('app', 'secret', { timeoutMs: -1 })).rejects.toThrow(RangeError)
  })
})

describe('chunked presigned PUT transport', () => {
  it('fails immediately with an ApiError on 403', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    const transport = {
      execute: vi.fn(async () => ({
        status: 403,
        headers: new Headers(),
        body: new TextEncoder().encode('forbidden'),
      })),
    }

    const error = await putToPresignedUrl(
      'https://example.com/signed?sig=secret',
      Buffer.from('abc'),
      1,
      2,
      undefined,
      '[test]',
      {},
      transport as never,
    ).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ httpStatus: 403, path: '/chunked-put' })
    expect(transport.execute).toHaveBeenCalledTimes(1)
  })
})

describe('timeout classification', () => {
  it('classifies a TimeoutError rejection as timeout, not network', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('The request timed out', 'TimeoutError'))
      }, { once: true })
    })))
    vi.useFakeTimers()
    const outcome = client.request('token', 'GET', '/v2/users/u1/messages', undefined, { timeoutMs: 10 })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10)
    expect(await outcome).toMatchObject({ reason: 'timeout' })
    vi.useRealTimers()
  })

  it('classifies a custom abort reason as aborted', async () => {
    const client = new ApiClient()
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('custom reason')), { once: true })
    })))
    const outcome = client.request('token', 'GET', '/v2/users/u1/messages', undefined, { signal: controller.signal })
      .catch((error: unknown) => error)
    controller.abort(new Error('custom reason'))
    expect(await outcome).toMatchObject({ reason: 'aborted' })
  })
})

describe('token shared wait', () => {
  it('lets a later waiter time out independently', async () => {
    let release!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const manager = new TokenManager()
    const first = manager.getAccessToken('app', 'secret')
    const second = manager.getAccessToken('app', 'secret', { timeoutMs: 10 }).catch((e: unknown) => e)
    expect(await second).toMatchObject({ reason: 'timeout' })

    release(new Response(JSON.stringify({ access_token: 'token', expires_in: 7200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    await expect(first).resolves.toBe('token')
  })
})

describe('responseType text and bytes', () => {
  it('returns text and bytes without JSON parsing', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('plain text', { status: 200, headers: { 'content-type': 'text/plain' } })))
    await expect(client.request('token', 'GET', '/v2/x', undefined, { responseType: 'text' })).resolves.toBe('plain text')
    const bytes = await client.request<Uint8Array>('token', 'GET', '/v2/x', undefined, { responseType: 'bytes' })
    expect(new TextDecoder().decode(bytes)).toBe('plain text')
  })
})

describe('stream cancel during backoff', () => {
  it('does not send another frame after cancel', async () => {
    const api = {
      sendC2CStreamMessage: vi.fn(async () => {
        throw new ApiError('rate limited', 429, '/stream')
      }),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    const outcome = session.update('hello')
    setTimeout(() => session.cancel(), 10)
    await expect(outcome).resolves.toBeUndefined()
    expect(api.sendC2CStreamMessage).toHaveBeenCalledTimes(1)
  })
})

describe('chunked PUT status handling', () => {
  it('rejects 3xx and 4xx without retrying', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    for (const status of [302, 400]) {
      const transport = {
        execute: vi.fn(async () => ({ status, headers: new Headers(), body: new TextEncoder().encode('no') })),
      }
      const error = await putToPresignedUrl('https://example.com/signed', Buffer.from('abc'), 1, 1, undefined, '[test]', {}, transport as never)
        .catch((e: unknown) => e)
      expect(error).toMatchObject({ httpStatus: status })
      expect(transport.execute).toHaveBeenCalledTimes(1)
    }
  })
})

describe('StreamSession completion', () => {
  it('sends a DONE frame after update', async () => {
    const api = { sendC2CStreamMessage: vi.fn(async () => ({ id: 'x' })) } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    await session.update('hello')
    await session.complete()
    expect(api.sendC2CStreamMessage).toHaveBeenCalledTimes(2)
  })

  it('includes unsent text in the DONE frame', async () => {
    const requests: Array<{ content_raw: string; input_state: number }> = []
    const api = {
      sendC2CStreamMessage: vi.fn(async (_creds: unknown, _openid: unknown, req: { content_raw: string; input_state: number }) => {
        requests.push(req)
        return { id: 'x' }
      }),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    await session.update('a')
    await session.update('a b c')
    await session.complete()
    expect(requests.at(-1)?.content_raw).toBe('a b c')
  })

  it('cancels an in-flight frame when cancel() is called', async () => {
    const api = {
      sendC2CStreamMessage: vi.fn((_creds: unknown, _openid: unknown, _req: unknown, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    const outcome = session.update('hello')
    setTimeout(() => session.cancel(), 10)
    await expect(outcome).resolves.toBeUndefined()
    expect(api.sendC2CStreamMessage).toHaveBeenCalledTimes(1)
  })
})

describe('persistent retry never codes', () => {
  it('does not persistently retry a 429 that carries a never-retry code', async () => {
    let calls = 0
    const policy = buildPartFinishPersistentPolicy(1000)
    policy.intervalMs = 1
    const error = await withRetry(async () => {
      calls++
      if (calls === 1) throw new ApiError('retry later', 400, '/part_finish', 40093001)
      throw new ApiError('rate limited', 429, '/part_finish', 40034100)
    }, { maxRetries: 0, baseDelayMs: 1, backoff: 'fixed' }, policy).catch((e: unknown) => e)

    expect(calls).toBe(2)
    expect(error).toMatchObject({ httpStatus: 429, bizCode: 40034100 })
  })
})

describe('StreamSession DONE retry', () => {
  it('retries a rate-limited DONE frame', async () => {
    let calls = 0
    const api = {
      sendC2CStreamMessage: vi.fn(async () => {
        calls++
        if (calls === 1) throw new ApiError('rate limited', 429, '/stream')
        return { id: 'x' }
      }),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    vi.useFakeTimers()
    const outcome = session.complete()
    await vi.advanceTimersByTimeAsync(1000)
    await expect(outcome).resolves.toMatchObject({ id: 'x' })
    expect(calls).toBe(2)
    vi.useRealTimers()
  })
})

describe('Retry-After propagation', () => {
  it('carries Retry-After on Token errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 100001, message: 'limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '2' },
    })))
    const manager = new TokenManager()
    const error = await manager.getAccessToken('app', 'secret').catch((e: unknown) => e)
    expect(error).toMatchObject({ retryAfterMs: 2000 })
  })

  it('stops a chunked PUT retry when Retry-After exceeds 30s', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    const transport = {
      execute: vi.fn(async () => ({
        status: 429,
        headers: new Headers({ 'retry-after': '60' }),
        body: new TextEncoder().encode('slow down'),
      })),
    }
    const error = await putToPresignedUrl('https://example.com/signed', Buffer.from('abc'), 1, 1, undefined, '[test]', {}, transport as never)
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ httpStatus: 429, retryAfterMs: 60_000 })
    expect(transport.execute).toHaveBeenCalledTimes(1)
  })

  it('waits at least Retry-After before retrying a chunked PUT', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    let calls = 0
    const transport = {
      execute: vi.fn(async () => {
        calls++
        if (calls === 1) {
          return { status: 429, headers: new Headers({ 'retry-after': '1' }), body: new TextEncoder().encode('slow down') }
        }
        return { status: 200, headers: new Headers(), body: new Uint8Array() }
      }),
    }
    vi.useFakeTimers()
    const outcome = putToPresignedUrl('https://example.com/signed', Buffer.from('abc'), 1, 1, undefined, '[test]', {}, transport as never)
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await outcome
    expect(calls).toBe(2)
    vi.useRealTimers()
  })
})

describe('QQBot stop during token prefetch', () => {
  function stubPendingTokenFetch() {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener(
        'abort',
        () => reject(new DOMException('aborted', 'AbortError')),
        { once: true },
      )
    })))
  }

  it.each(['sync', 'async'] as const)('stops cleanly during %s token prefetch', async (tokenPrefetch) => {
    stubPendingTokenFetch()
    const bot = new QQBot({ appId: 'app', appSecret: 'secret', tokenPrefetch })
    const onError = vi.fn()
    bot.on('error', onError)

    const run = bot.start()
    await Promise.resolve()
    bot.stop()

    await expect(run).resolves.toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onError).not.toHaveBeenCalled()
  })

  it('can restart immediately after a stop during token prefetch', async () => {
    stubPendingTokenFetch()
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })

    const first = bot.start()
    await Promise.resolve()
    bot.stop()
    const second = bot.start()
    await Promise.resolve()
    bot.stop()

    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toBeUndefined()
  })
})

describe('stream Retry-After cap', () => {
  it('rejects immediately when Retry-After exceeds 30s', async () => {
    const api = {
      sendC2CStreamMessage: vi.fn(async () => {
        throw new ApiError('rate limited', 429, '/stream', undefined, undefined, undefined, { retryAfterMs: 3_600_000 })
      }),
    } as never
    const session = new StreamSession(api, {
      openid: 'u1',
      msgId: 'm1',
      creds: { appId: 'a', clientSecret: 's' },
    })
    await expect(session.update('hello')).rejects.toMatchObject({ reason: undefined, httpStatus: 429 })
    expect(api.sendC2CStreamMessage).toHaveBeenCalledTimes(1)
  })
})

describe('withRetry Retry-After lower bound', () => {
  it('waits at least Retry-After before retrying', async () => {
    let calls = 0
    const rateLimited = new ApiError('rate limited', 429, '/x', undefined, undefined, undefined, { retryAfterMs: 1000 })
    vi.useFakeTimers()
    const outcome = withRetry(async () => {
      calls++
      if (calls === 1) throw rateLimited
      return 'ok'
    }, {
      maxRetries: 1,
      baseDelayMs: 1,
      backoff: 'fixed',
      jitter: true,
      respectRetryAfter: true,
      shouldRetry: () => true,
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(outcome).resolves.toBe('ok')
    expect(calls).toBe(2)
    vi.useRealTimers()
  })
})

describe('chunked PUT backoff cancellation', () => {
  it('aborts a retry delay promptly', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    const controller = new AbortController()
    const transport = {
      execute: vi.fn(async () => ({ status: 500, headers: new Headers(), body: new Uint8Array() })),
    }
    vi.useFakeTimers()
    const outcome = putToPresignedUrl('https://example.com/signed', Buffer.from('abc'), 1, 1, undefined, '[test]', { signal: controller.signal }, transport as never)
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(200)
    controller.abort()
    expect(await outcome).toMatchObject({ reason: 'aborted' })
    expect(transport.execute).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })
})

describe('runWithConcurrency cancellation', () => {
  it('does not start later batches after a failure', async () => {
    const { runWithConcurrency } = await import('../src/protocol/api/media-chunked.js')
    let third = 0
    const onError = vi.fn()
    await expect(runWithConcurrency([
      async () => { throw new Error('part failed') },
      async () => { await new Promise((resolve) => setTimeout(resolve, 5)) },
      async () => { third++ },
    ], 2, onError)).rejects.toThrow('part failed')
    expect(third).toBe(0)
    expect(onError).toHaveBeenCalledOnce()
  })
})

describe('chunked upload part cancellation', () => {
  it('aborts the other part in the same batch when one part fails', async () => {
    const request = vi.fn(async (_token: string, _method: string, path: string) => {
      if (path.includes('upload_prepare')) {
        return {
          upload_id: 'upload-1',
          block_size: 2,
          concurrency: 2,
          parts: [
            { index: 1, presigned_url: 'https://example.com/part-1' },
            { index: 2, presigned_url: 'https://example.com/part-2' },
          ],
        }
      }
      if (path.includes('upload_part_finish')) return {}
      return { file_uuid: '', file_info: 'file-info', ttl: 0 }
    })
    let secondSignal: AbortSignal | undefined
    const transport = {
      execute: vi.fn((req: { url: string }, signal: AbortSignal) => {
        if (req.url.endsWith('part-1')) {
          return Promise.resolve({ status: 400, headers: new Headers(), body: new Uint8Array() })
        }
        secondSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }),
    }
    setCOSTransportForTests(transport as never)
    const api = new ChunkedMediaApi({ request } as never, { getAccessToken: async () => 'token' } as never)

    const error = await api.uploadChunked({
      scope: 'c2c',
      targetId: 'u1',
      fileType: MediaFileType.IMAGE,
      source: { kind: 'buffer', buffer: Buffer.from('abcd') },
      creds: { appId: 'a', clientSecret: 's' },
    }).catch((e: unknown) => e)

    expect(error).toMatchObject({ httpStatus: 400 })
    expect(secondSignal?.aborted).toBe(true)
    expect(request.mock.calls.some((call) => String(call[2]).includes('upload_part_finish'))).toBe(false)
    setCOSTransportForTests()
  })
})

describe('persistent retry Retry-After', () => {
  it('waits for Retry-After when it is longer than intervalMs', async () => {
    let calls = 0
    vi.useFakeTimers()
    const outcome = withRetry(async () => {
      calls++
      if (calls === 1) throw new ApiError('retry later', 400, '/part_finish', 40093001)
      if (calls === 2) {
        throw new ApiError('rate limited', 429, '/part_finish', undefined, undefined, undefined, { retryAfterMs: 50 })
      }
      return 'ok'
    }, { maxRetries: 0, baseDelayMs: 1, backoff: 'fixed' }, {
      timeoutMs: 1000,
      intervalMs: 1,
      maxTransientErrors: 3,
      shouldPersistRetry: (e) => e instanceof ApiError && e.bizCode === 40093001,
    })

    await vi.advanceTimersByTimeAsync(49)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    await expect(outcome).resolves.toBe('ok')
    expect(calls).toBe(3)
    vi.useRealTimers()
  })
})

describe('upload retry policies', () => {
  it('does not retry ordinary 4xx or timeouts for /files', () => {
    const shouldRetry = INTERNAL_UPLOAD_RETRY_POLICY.shouldRetry!
    expect(shouldRetry(new ApiError('bad request', 400, '/files'), 0)).toBe(false)
    expect(shouldRetry(new ApiError('timeout', 0, '/files', undefined, undefined, 'timeout'), 0)).toBe(false)
  })

  it('retries timeouts for part_finish and complete_upload', () => {
    const timeout = new ApiError('timeout', 0, '/x', undefined, undefined, 'timeout')
    expect(INTERNAL_PART_FINISH_RETRY_POLICY.shouldRetry!(timeout, 0)).toBe(true)
    expect(INTERNAL_COMPLETE_UPLOAD_RETRY_POLICY.shouldRetry!(timeout, 0)).toBe(true)
  })

  it('treats 50000000~59999999 as backoff-retryable', () => {
    const error = new ApiError('transient', 400, '/x', 50000001)
    expect(shouldRetryOperation(error, { idempotent: true, retryOnTimeout: false })).toBe(true)
  })
})

describe('srvSendMsg behavior', () => {
  it('does not retry /files when srvSendMsg is true', async () => {
    const request = vi.fn(async () => { throw new ApiError('server error', 500, '/files') })
    const media = new MediaApi({ request } as never, { getAccessToken: async () => 'token' } as never)
    await expect(media.uploadMedia('c2c', 'u1', MediaFileType.IMAGE, { appId: 'a', clientSecret: 's' }, {
      fileData: 'abc',
      srvSendMsg: true,
    })).rejects.toMatchObject({ httpStatus: 500 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects large uploads with srvSendMsg instead of silently dropping the message', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    await expect(bot.uploadMedia({
      target: { scope: 'c2c', targetId: 'u1' },
      fileType: MediaFileType.IMAGE,
      buffer: Buffer.alloc(10 * 1024 * 1024),
      srvSendMsg: true,
    })).rejects.toThrow(/srvSendMsg/)
  })
})

describe('response and Retry-After handling', () => {
  it('treats a 2xx response with a business code as success', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 123, id: 'x' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
    await expect(client.request('token', 'POST', '/v2/x', {})).resolves.toMatchObject({ code: 123 })
  })

  it('parses an HTTP-date Retry-After header', () => {
    const future = new Date(Date.now() + 3000).toUTCString()
    const parsed = parseRetryAfterMs(future)
    expect(parsed).toBeGreaterThan(2000)
    expect(parsed).toBeLessThanOrEqual(3000)
  })
})

describe('timeouts and redaction', () => {
  it('times out when the Token response body stalls', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => Promise.resolve({
      status: 200,
      headers: new Headers(),
      arrayBuffer: () => new Promise<ArrayBuffer>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      }),
    } as unknown as Response)))
    const manager = new TokenManager()
    const outcome = manager.getAccessToken('app', 'secret').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await outcome).toMatchObject({ reason: 'timeout' })
    vi.useRealTimers()
  })

  it('honors the client default timeout configuration', async () => {
    vi.useFakeTimers()
    const client = new ApiClient({ defaultTimeoutMs: 20 })
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })))
    const outcome = client.request('token', 'GET', '/v2/x').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(20)
    expect(await outcome).toMatchObject({ reason: 'timeout' })
    vi.useRealTimers()
  })

  it('does not leak a presigned URL when the image PUT fails at the network layer', async () => {
    const { MediaImageApi } = await import('../src/protocol/api/media-images.js')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket closed') }))
    const api = new MediaImageApi({} as never, { getAccessToken: async () => 'token' } as never)
    const error = await api.put('https://example.com/signed?sig=secret', Buffer.from('abc'), 'image/png').catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).path).toBe('/media-images/put')
    expect((error as ApiError).message).not.toContain('sig=secret')
  })
})

describe('image PUT status handling', () => {
  it.each([302, 304])('rejects HTTP %i instead of treating it as success', async (status) => {
    const { MediaImageApi } = await import('../src/protocol/api/media-images.js')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status, headers: { 'content-type': 'text/plain' } })))
    const api = new MediaImageApi({} as never, { getAccessToken: async () => 'token' } as never)
    await expect(api.put('https://example.com/signed', Buffer.from('abc'), 'image/png'))
      .rejects.toMatchObject({ httpStatus: status, path: '/media-images/put' })
  })
})

describe('part_finish persistent retry in the upload flow', () => {
  it('keeps polling until part_finish succeeds', async () => {
    let partFinishCalls = 0
    const request = vi.fn(async (_token: string, _method: string, path: string) => {
      if (path.includes('upload_prepare')) {
        return {
          upload_id: 'upload-1',
          block_size: 4,
          concurrency: 1,
          retry_timeout: 2,
          parts: [{ index: 1, presigned_url: 'https://example.com/part-1' }],
        }
      }
      if (path.includes('upload_part_finish')) {
        partFinishCalls++
        if (partFinishCalls <= 2) throw new ApiError('retry later', 400, path, 40093001)
        return {}
      }
      return { file_uuid: '', file_info: 'file-info', ttl: 0 }
    })
    setCOSTransportForTests({
      execute: vi.fn(async () => ({ status: 200, headers: new Headers(), body: new Uint8Array() })),
    } as never)
    const api = new ChunkedMediaApi({ request } as never, { getAccessToken: async () => 'token' } as never)

    vi.useFakeTimers()
    const outcome = api.uploadChunked({
      scope: 'c2c',
      targetId: 'u1',
      fileType: MediaFileType.IMAGE,
      source: { kind: 'buffer', buffer: Buffer.from('abcd') },
      creds: { appId: 'a', clientSecret: 's' },
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(partFinishCalls).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(outcome).resolves.toMatchObject({ file_info: 'file-info' })
    expect(partFinishCalls).toBe(3)
    vi.useRealTimers()
    setCOSTransportForTests()
  })
})

describe('CR regression fixes', () => {
  it('does not reject large fileData with srvSendMsg', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    vi.spyOn(bot.mediaApi, 'uploadMedia').mockResolvedValue({ file_uuid: '', file_info: 'file-info', ttl: 0 })
    const fileData = Buffer.alloc(7 * 1024 * 1024).toString('base64')
    await expect(bot.uploadMedia({
      target: { scope: 'c2c', targetId: 'u1' },
      fileType: MediaFileType.FILE,
      fileData,
      srvSendMsg: true,
    })).resolves.toMatchObject({ file_info: 'file-info' })
  })

  it('does not start a PUT when cancelled during prepare', async () => {
    let releasePrepare!: (value: unknown) => void
    const request = vi.fn((_token: string, _method: string, path: string) => {
      if (path.includes('upload_prepare')) return new Promise((resolve) => { releasePrepare = resolve })
      return Promise.resolve({})
    })
    const transport = { execute: vi.fn(async () => ({ status: 200, headers: new Headers(), body: new Uint8Array() })) }
    setCOSTransportForTests(transport as never)
    const api = new ChunkedMediaApi({ request } as never, { getAccessToken: async () => 'token' } as never)
    const controller = new AbortController()
    const outcome = api.uploadChunked({
      scope: 'c2c',
      targetId: 'u1',
      fileType: MediaFileType.IMAGE,
      source: { kind: 'buffer', buffer: Buffer.from('abcd') },
      creds: { appId: 'a', clientSecret: 's' },
      signal: controller.signal,
    }).catch((error: unknown) => error)

    await vi.waitFor(() => expect(releasePrepare).toBeTypeOf('function'))
    controller.abort()
    releasePrepare({
      upload_id: 'upload-1',
      block_size: 4,
      concurrency: 1,
      parts: [{ index: 1, presigned_url: 'https://example.com/part-1' }],
    })
    expect(await outcome).toMatchObject({ reason: 'aborted' })
    expect(transport.execute).not.toHaveBeenCalled()
    setCOSTransportForTests()
  })

  it('throws an ApiError for an unexpected 204 response', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await expect(client.request('token', 'POST', '/v2/x', {})).rejects.toBeInstanceOf(ApiError)
  })

  it('keeps sendWakeup compatible with msgId', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    const send = vi.spyOn(bot, 'send').mockResolvedValue({ id: 'x' } as never)
    await bot.sendWakeup({ scope: 'c2c', targetId: 'u1', msgId: 'm1' }, 'hello')
    expect(send).toHaveBeenCalledOnce()
  })

  it('aborts persistent retry immediately when Retry-After exceeds the remaining budget', async () => {
    let calls = 0
    const startedAt = Date.now()
    const error = await withRetry(async () => {
      calls++
      if (calls === 1) throw new ApiError('retry later', 400, '/part_finish', 40093001)
      throw new ApiError('rate limited', 429, '/part_finish', undefined, undefined, undefined, { retryAfterMs: 2000 })
    }, { maxRetries: 0, baseDelayMs: 1, backoff: 'fixed' }, {
      timeoutMs: 1000,
      intervalMs: 1,
      maxTransientErrors: 3,
      shouldPersistRetry: (e) => e instanceof ApiError && e.bizCode === 40093001,
    }).catch((e: unknown) => e)
    expect(calls).toBe(2)
    expect(error).toMatchObject({ httpStatus: 429 })
    expect(Date.now() - startedAt).toBeLessThan(200)
  })

  it('reports a Token 502 HTML response with status and Retry-After', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>bad gateway</html>', {
      status: 502,
      headers: { 'content-type': 'text/html', 'retry-after': '3' },
    })))
    const manager = new TokenManager()
    const error = await manager.getAccessToken('app', 'secret').catch((e: unknown) => e)
    expect(error).toMatchObject({ httpStatus: 502, retryAfterMs: 3000 })
    expect((error as ApiError).message).not.toMatch(/parse/i)
  })

  it('includes the underlying cause in network error messages', async () => {
    const client = new ApiClient()
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch failed', { cause: new Error('ECONNRESET') })
    }))
    const error = await client.request('token', 'GET', '/v2/x').catch((e: unknown) => e)
    expect((error as ApiError).message).toContain('ECONNRESET')
  })
})

describe('soft-limit downgrade', () => {
  it('uploads an oversized image as a file', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    const upload = vi.spyOn(bot.mediaApi, 'uploadMedia').mockResolvedValue({ file_uuid: '', file_info: 'file-info', ttl: 0 })
    await bot.uploadMedia({
      target: { scope: 'c2c', targetId: 'u1' },
      fileType: MediaFileType.IMAGE,
      fileData: Buffer.alloc(21 * 1024 * 1024, 0x61).toString('base64'),
      fileName: 'large.png',
    })
    expect(upload.mock.calls[0]?.[2]).toBe(MediaFileType.FILE)
  })

  it('uploads an oversized image as a file on the chunked path', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    const upload = vi.spyOn(bot.chunkedMediaApi, 'uploadChunked').mockResolvedValue({ file_uuid: '', file_info: 'file-info', ttl: 0 })
    await bot.uploadMedia({
      target: { scope: 'c2c', targetId: 'u1' },
      fileType: MediaFileType.IMAGE,
      buffer: Buffer.alloc(21 * 1024 * 1024, 0x61),
      fileName: 'large.png',
    })
    expect(upload.mock.calls[0]?.[0]).toMatchObject({ fileType: MediaFileType.FILE })
  })
})

describe('204 handling by API surface', () => {
  it('returns undefined for bot.api.* 204 responses', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await expect(bot.api.delete('/channels/123/members/456')).resolves.toBeUndefined()
  })

  it('keeps throwing ApiError when sendText receives 204', async () => {
    const bot = new QQBot({ appId: 'app', appSecret: 'secret' })
    vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await expect(bot.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi')).rejects.toBeInstanceOf(ApiError)
  })
})

describe('chunked 403 short-circuit', () => {
  it('does not retry when the transport throws a 403 ApiError', async () => {
    const { putToPresignedUrl } = await import('../src/protocol/api/media-chunked.js')
    const transport = {
      execute: vi.fn(async () => {
        throw new ApiError('forbidden', 403, '/chunked-put')
      }),
    }
    const error = await putToPresignedUrl('https://example.com/signed', Buffer.from('abc'), 1, 1, undefined, '[test]', {}, transport as never)
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ httpStatus: 403 })
    expect(transport.execute).toHaveBeenCalledTimes(1)
  })
})

describe('upload_config handling', () => {
  it('uses retry_timeout from upload_config for part_finish polling', async () => {
    let partFinishCalls = 0
    const request = vi.fn(async (_token: string, _method: string, path: string) => {
      if (path.includes('upload_prepare')) {
        return {
          upload_id: 'upload-1',
          block_size: 4,
          parts: [{ index: 1, presigned_url: 'https://example.com/part-1' }],
          upload_config: { concurrency: 1, retry_timeout: 1, retry_delay: 1 },
        }
      }
      if (path.includes('upload_part_finish')) {
        partFinishCalls++
        throw new ApiError('retry later', 400, path, 40093001)
      }
      return { file_uuid: '', file_info: 'file-info', ttl: 0 }
    })
    setCOSTransportForTests({
      execute: vi.fn(async () => ({ status: 200, headers: new Headers(), body: new Uint8Array() })),
    } as never)
    const api = new ChunkedMediaApi({ request } as never, { getAccessToken: async () => 'token' } as never)

    vi.useFakeTimers()
    const outcome = api.uploadChunked({
      scope: 'c2c',
      targetId: 'u1',
      fileType: MediaFileType.IMAGE,
      source: { kind: 'buffer', buffer: Buffer.from('abcd') },
      creds: { appId: 'a', clientSecret: 's' },
    }).catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(1000)
    const error = await outcome
    expect(partFinishCalls).toBeGreaterThanOrEqual(2)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).bizCode).toBe(40093001)
    vi.useRealTimers()
    setCOSTransportForTests()
  })
})

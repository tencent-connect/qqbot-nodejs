import * as crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, QQBot } from '../src/index.js';
import { detectMarkdownImageMime, MARKDOWN_IMAGE_DEFAULT_TTL_SEC } from '../src/protocol/index.js';

/** Minimal PNG header (signature + IHDR width/height) sufficient for MIME/dimension parsing. */
function pngBuffer(width = 2, height = 3): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function createBot() {
  const bot = new QQBot({ appId: 'app', appSecret: 'secret' });
  vi.spyOn(bot.tokenManager, 'getAccessToken').mockResolvedValue('token');
  return bot;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('detectMarkdownImageMime', () => {
  it('recognizes PNG / JPEG / GIF / WebP magic bytes', () => {
    expect(detectMarkdownImageMime(pngBuffer())).toBe('image/png');
    expect(detectMarkdownImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectMarkdownImageMime(Buffer.from('GIF89a', 'ascii'))).toBe('image/gif');
    expect(
      detectMarkdownImageMime(Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    ).toBe('image/webp');
    expect(detectMarkdownImageMime(Buffer.from('<svg/>'))).toBeNull();
  });
});

describe('uploadMarkdownImage', () => {
  it('runs prepare -> presigned PUT -> complete and returns dimensions', async () => {
    const bot = createBot();
    const bytes = pngBuffer();
    const request = vi.spyOn(bot.apiClient, 'request').mockImplementation(async (_token, method, path) => {
      if (method === 'POST' && path === '/v2/media-images/prepare') {
        return { upload_id: 'up1', presigned_url: 'https://cos.example/put/up1' } as never;
      }
      if (method === 'POST' && path === '/v2/media-images/complete') {
        return {
          image_id: 'img1',
          url: 'qqbot-media://image/v1/abc',
          ttl: 1234,
          preview_url: 'https://preview.example/img1',
        } as never;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200, headers: { etag: '"0123456789abcdef0123456789abcdef"' } }),
    );

    const result = await bot.uploadMarkdownImage({ buffer: bytes, fileName: 'a.png' });

    const md5 = crypto.createHash('md5').update(bytes).digest('hex');
    const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
    expect(request.mock.calls[0]![1]).toBe('POST');
    expect(request.mock.calls[0]![2]).toBe('/v2/media-images/prepare');
    expect(request.mock.calls[0]![3]).toEqual({
      file_name: 'a.png',
      file_size: bytes.length,
      content_type: 'image/png',
      md5,
      sha1,
    });
    expect(request.mock.calls[1]![2]).toBe('/v2/media-images/complete');
    // complete 使用 PUT 返回的 ETag 作为 md5。
    expect(request.mock.calls[1]![3]).toEqual({
      upload_id: 'up1',
      md5: '0123456789abcdef0123456789abcdef',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://cos.example/put/up1');
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
    });
    expect((init as RequestInit).body).toBe(bytes);
    expect((init as RequestInit).headers).not.toHaveProperty('Authorization');

    expect(result).toMatchObject({
      image_id: 'img1',
      url: 'qqbot-media://image/v1/abc',
      ttl: 1234,
      preview_url: 'https://preview.example/img1',
      width: 2,
      height: 3,
      content_type: 'image/png',
      file_name: 'a.png',
    });
  });

  it('accepts a data URL and defaults file name / ttl', async () => {
    const bot = createBot();
    const bytes = pngBuffer();
    const request = vi.spyOn(bot.apiClient, 'request').mockImplementation(async (_token, method, path) => {
      if (method === 'POST' && path === '/v2/media-images/prepare') {
        return { upload_id: 'up2', presigned_url: 'https://cos.example/put/up2' } as never;
      }
      if (method === 'POST' && path === '/v2/media-images/complete') {
        return { url: 'qqbot-media://image/v1/default' } as never;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));

    const result = await bot.uploadMarkdownImage({
      fileData: `data:image/png;base64,${bytes.toString('base64')}`,
    });
    const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
    expect(request.mock.calls[0]![3]).toMatchObject({
      file_name: `img_${sha1.slice(0, 12)}.png`,
      content_type: 'image/png',
    });
    expect(result).toMatchObject({
      image_id: 'up2',
      url: 'qqbot-media://image/v1/default',
      ttl: MARKDOWN_IMAGE_DEFAULT_TTL_SEC,
    });
  })

  it('normalizes file name extensions to match the detected content type', async () => {
    const bot = createBot();
    vi.spyOn(bot.apiClient, 'request').mockImplementation(async (_token, _method, path) => {
      if (path === '/v2/media-images/prepare') {
        return { upload_id: 'up', presigned_url: 'https://cos.example/put' } as never;
      }
      return { url: 'qqbot-media://image/v1/x', image_id: 'img' } as never;
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));

    await expect(bot.uploadMarkdownImage({ buffer: pngBuffer(), fileName: 'chart' })).resolves.toMatchObject({
      file_name: 'chart.png',
    });
    await expect(
      bot.uploadMarkdownImage({ buffer: pngBuffer(), fileName: 'chart.jpg' }),
    ).rejects.toThrow(/does not match content_type/);
    await expect(
      bot.uploadMarkdownImage({
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]),
        fileName: 'photo.jpg',
      }),
    ).resolves.toMatchObject({ file_name: 'photo.jpg' });
  });

  it('rejects invalid inputs before calling the platform', async () => {
    const bot = createBot();
    const request = vi.spyOn(bot.apiClient, 'request');
    await expect(bot.uploadMarkdownImage({})).rejects.toThrow(/one of buffer\/fileData\/localPath/);
    await expect(bot.uploadMarkdownImage({ buffer: pngBuffer(), fileData: 'x' })).rejects.toThrow(
      /mutually exclusive/,
    );
    await expect(bot.uploadMarkdownImage({ buffer: Buffer.alloc(0) })).rejects.toThrow(/empty/);
    await expect(bot.uploadMarkdownImage({ buffer: Buffer.from('not an image') })).rejects.toThrow(
      /unsupported image format/,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('wraps presigned PUT failures in ApiError with the HTTP status', async () => {
    const bot = createBot();
    vi.spyOn(bot.apiClient, 'request').mockImplementation(async (_token, method, path) => {
      if (path === '/v2/media-images/prepare') {
        return { upload_id: 'up3', presigned_url: 'https://cos.example/put/up3' } as never;
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('denied', { status: 403 }));

    await expect(bot.uploadMarkdownImage({ buffer: pngBuffer() })).rejects.toMatchObject({
      name: 'ApiError',
      httpStatus: 403,
    });
  });

  it('surfaces malformed prepare / complete answers as ApiError', async () => {
    const bot = createBot();
    const request = vi.spyOn(bot.apiClient, 'request');
    request.mockResolvedValueOnce({ upload_id: 'up', presigned_url: '' } as never);
    await expect(bot.uploadMarkdownImage({ buffer: pngBuffer() })).rejects.toBeInstanceOf(ApiError);

    request.mockResolvedValueOnce({ upload_id: 'up', presigned_url: 'https://cos.example/put' } as never);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    request.mockResolvedValueOnce({ image_id: 'x' } as never);
    await expect(bot.uploadMarkdownImage({ buffer: pngBuffer() })).rejects.toThrow(/without url/);
  });
});

describe('markdown image material management', () => {
  it('lists normalized materials with cursor pagination and deletes by encoded id', async () => {
    const bot = createBot();
    const request = vi.spyOn(bot.apiClient, 'request').mockImplementation(async (_token, method, path, body) => {
      if (method === 'GET' && path === '/v2/media-images') {
        return {
          data: {
            total: '2',
            images: [
              { image_id: 'i1', url: 'qqbot-media://image/v1/1', created_at: 100, expires_at: 200 },
              { image_id: 123 },
            ],
            next_cursor: 'next-page',
          },
        } as never;
      }
      if (method === 'GET' && path === '/v2/media-images?cursor=next-page') {
        return {
          images: [{ image_id: 'i2', file_name: 'b.png' }],
          next_cursor: '',
          total: 2,
        } as never;
      }
      if (method === 'GET' && path === '/v2/media-images?cursor=a%2Fb') {
        return { images: [], next_cursor: '', total: 0 } as never;
      }
      if (method === 'DELETE' && path === '/v2/media-images/i%2F2/delete') {
        expect(body).toBeUndefined();
        return undefined as never;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await expect(bot.listMarkdownImages()).resolves.toEqual({
      images: [
        { image_id: 'i1', url: 'qqbot-media://image/v1/1', created_at: 100, expires_at: 200 },
      ],
      next_cursor: 'next-page',
      total: 2,
    });
    await expect(bot.listMarkdownImages({ cursor: 'next-page' })).resolves.toEqual({
      images: [{ image_id: 'i2', file_name: 'b.png' }],
      next_cursor: '',
      total: 2,
    });
    await bot.listMarkdownImages({ cursor: 'a/b' });
    expect(request.mock.calls.at(-1)![2]).toBe('/v2/media-images?cursor=a%2Fb');
    await bot.deleteMarkdownImage('i/2');
    expect(request.mock.calls.at(-1)![1]).toBe('DELETE');
    expect(request.mock.calls.at(-1)![2]).toBe('/v2/media-images/i%2F2/delete');
  })

  it('exposes the mediaImageApi primitive with prepare/list/delete methods', () => {
    const bot = createBot();
    expect(bot.mediaImageApi.prepare).toBeTypeOf('function');
    expect(bot.mediaImageApi.complete).toBeTypeOf('function');
    expect(bot.mediaImageApi.list).toBeTypeOf('function');
    expect(bot.mediaImageApi.delete).toBeTypeOf('function');
    expect(bot.mediaImageApi.upload).toBeTypeOf('function');
  });
});

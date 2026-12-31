/**
 * Public API type contract.
 *
 * Runtime behaviour is covered by the other suites; this file is compiled by
 * `npm run typecheck:types` so accidental changes to the public signatures
 * fail CI instead of reaching consumers.
 */
import { expectTypeOf } from 'vitest'
import type { RequestOptions, RetryPolicy } from '../src/protocol/index.js'
import type {
  ApiError,
  ApiErrorReason,
  KeyboardButton,
  MessageRequest,
  MsgType,
  OperationOptions,
  QQBot,
  ReplyTarget,
  SendMessageOptions,
  StreamMessageRequest,
} from '../src/index.js'

expectTypeOf<ReplyTarget['scope']>().toEqualTypeOf<'c2c' | 'group'>()
expectTypeOf<NonNullable<SendMessageOptions['msgType']>>().toEqualTypeOf<MsgType>()
expectTypeOf<NonNullable<SendMessageOptions['signal']>>().toEqualTypeOf<AbortSignal>()
expectTypeOf<Parameters<QQBot['send']>[0]>().toEqualTypeOf<SendMessageOptions>()
expectTypeOf<Parameters<QQBot['sendRawMessage']>[0]>().toEqualTypeOf<Pick<ReplyTarget, 'scope' | 'targetId'>>()
expectTypeOf<Parameters<QQBot['sendRawMessage']>[1]>().toEqualTypeOf<MessageRequest>()
expectTypeOf<Parameters<QQBot['sendStreamMessage']>[0]>().toEqualTypeOf<string>()
expectTypeOf<Parameters<QQBot['sendStreamMessage']>[1]>().toEqualTypeOf<StreamMessageRequest>()
expectTypeOf<NonNullable<MessageRequest['keyboard']>>().toEqualTypeOf<import('../src/index.js').Keyboard>()
expectTypeOf<NonNullable<MessageRequest['card']>>().toEqualTypeOf<import('../src/index.js').MessageCard>()
expectTypeOf<NonNullable<MessageRequest['suggest_prompt']>>().toEqualTypeOf<import('../src/index.js').SuggestPrompt[]>()
expectTypeOf<NonNullable<KeyboardButton['action']>['type']>().toEqualTypeOf<number | undefined>()
expectTypeOf<ApiError['httpStatus']>().toEqualTypeOf<number>()
expectTypeOf<ApiError['reason']>().toEqualTypeOf<ApiErrorReason | undefined>()

expectTypeOf<OperationOptions['signal']>().toEqualTypeOf<AbortSignal | undefined>()
expectTypeOf<OperationOptions['timeoutMs']>().toEqualTypeOf<number | undefined>()
expectTypeOf<RequestOptions['responseType']>().toEqualTypeOf<'json' | 'text' | 'bytes' | 'none' | undefined>()
expectTypeOf<RequestOptions['allowEmptyResponse']>().toEqualTypeOf<boolean | undefined>()
expectTypeOf<RetryPolicy['maxRetries']>().toEqualTypeOf<number>()
expectTypeOf<RetryPolicy['shouldRetry']>().toEqualTypeOf<((error: Error, attempt: number) => boolean) | undefined>()
expectTypeOf<RetryPolicy['maxDelayMs']>().toEqualTypeOf<number | undefined>()

type SendMessageKeyboard = NonNullable<SendMessageOptions['keyboard']>
expectTypeOf<SendMessageKeyboard['content']>().toEqualTypeOf<{ rows: import('../src/index.js').KeyboardRow[] } | undefined>()

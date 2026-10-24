import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import auth from '../../config/auth.json'
import { executeGenAI, getApiKeys } from '../../src/utils/gemini/core'
import { executeMemoryOp } from '../../src/utils/gemini/mem0'
import { MemoryRepository } from '../../src/utils/memoryRepository'

const originalAuth = { ...auth }
let sequence = 0

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('GEMINI_API_KEYS', `memory-latency-test-key-${++sequence}`)
  vi.stubEnv('GEMINI_API_KEY', '')
  Object.assign(auth, { geminiApiKeys: [], geminiApiKey: undefined, geminiApiKeyNew: undefined })
  for (const key of getApiKeys()) key.cooldownUntil = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  Object.assign(auth, originalAuth)
})

const options = { scopeUserId: 'latency-user', subjectUserId: 'latency-user' }

test('a stalled memory search releases the reply path within 2500ms', async () => {
  const search = vi.fn(() => new Promise(() => {}))
  const repository = new MemoryRepository({ memoryFactory: () => ({ search }) })
  const assertion = expect(repository.search('測試', options)).rejects.toThrow('deadline')
  await vi.advanceTimersByTimeAsync(2500)
  await assertion
  expect(search).toHaveBeenCalledTimes(1)
})

test('a failed memory search does not enter the 120 second retry wait', async () => {
  const search = vi.fn().mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
  const repository = new MemoryRepository({ memoryFactory: () => ({ search }) })
  const start = Date.now()
  const assertion = expect(repository.search('測試', options)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(2500)
  await assertion
  expect(Date.now() - start).toBe(2500)
  expect(search).toHaveBeenCalledTimes(1)
})

test('background extraction failures do not cool down foreground API keys', async () => {
  await expect(
    executeMemoryOp(
      async () => {
        throw Object.assign(new Error('unavailable'), { status: 503 })
      },
      {
        memoryFactory: () => ({}),
        maxAttempts: 1,
        cooldownScope: 'background'
      }
    )
  ).rejects.toThrow()
  expect(getApiKeys()[0].cooldownUntil).toBe(0)
  const search = vi.fn().mockResolvedValue({ results: [] })
  const repository = new MemoryRepository({ memoryFactory: () => ({ search }) })
  await expect(repository.search('測試', options)).resolves.toEqual({ results: [] })
  expect(search).toHaveBeenCalledTimes(2)
})

test('local cancellation does not retry or cool down generation keys', async () => {
  const controller = new AbortController()
  const generate = vi.fn(async () => {
    controller.abort()
    throw Object.assign(new Error('cancelled request'), { status: 503 })
  })
  await expect(executeGenAI(generate, controller.signal)).rejects.toThrow()
  expect(generate).toHaveBeenCalledTimes(1)
  expect(getApiKeys()[0].cooldownUntil).toBe(0)
})

test('a late primary result cannot start another search after the deadline', async () => {
  let finish: ((result: { results: unknown[] }) => void) | undefined
  const search = vi.fn(
    () =>
      new Promise<{ results: unknown[] }>(resolve => {
        finish = resolve
      })
  )
  const repository = new MemoryRepository({ memoryFactory: () => ({ search }) })
  const assertion = expect(repository.search('測試', options)).rejects.toThrow('deadline')
  await vi.advanceTimersByTimeAsync(2500)
  await assertion
  finish?.({ results: [] })
  await vi.advanceTimersByTimeAsync(0)
  expect(search).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

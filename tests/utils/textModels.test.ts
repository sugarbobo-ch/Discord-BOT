import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import axios from 'axios'
import { generateContentWithPolicy } from '../../src/utils/gemini/thinkingPolicy'
import type { TextMode } from '../../src/utils/gemini/textModels'

const { google } = vi.hoisted(() => ({ google: vi.fn() }))
vi.mock('axios')
vi.mock('../../src/utils/gemini/core', () => ({
  MODEL_NAME: 'gemma-4-31b-it',
  getApiKey: () => 'test',
  getAiClient: () => ({ models: { generateContent: google } }),
  executeGenAI: (fn: any) => fn({ models: { generateContent: google } })
}))

const post = vi.mocked(axios.post)
const success = { data: { choices: [{ message: { content: '回覆', reasoning: 'internal' } }] } }
function ask(
  textMode: TextMode,
  config = {},
  parts: any[] = [{ text: 'system' }, { text: 'question' }]
) {
  return generateContentWithPolicy({
    operation: 'conversation',
    textMode,
    request: { contents: [{ parts }], config }
  })
}

let start = Date.now()
beforeEach(() => {
  vi.useFakeTimers()
  start += 120000
  vi.setSystemTime(start)
  vi.resetAllMocks()
  vi.stubEnv('GROQ_API_KEY', 'test-only')
  post.mockResolvedValue(success)
  google.mockResolvedValue({ candidates: [{ content: { parts: [{ text: 'Gemma' }] } }] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

test.each([
  ['quick', 'openai/gpt-oss-20b'],
  ['general', 'qwen/qwen3.8-27b'],
  ['grounded', 'qwen/qwen3.8-27b']
] as const)('routes %s without returning private reasoning', async (mode, model) => {
  const result = await ask(mode)
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.calls[0][1]).toMatchObject({
    model,
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'question' }
    ]
  })
  expect(result.candidates[0].content.parts).toEqual([{ text: '回覆' }])
  expect(google).not.toHaveBeenCalled()
})

test('fails over from Gemma on 503 without retrying or sleeping', async () => {
  google.mockRejectedValueOnce({ status: 503 })
  await ask('analysis')
  expect(google).toHaveBeenCalledOnce()
  expect(post.mock.calls[0][1]).toMatchObject({ model: 'qwen/qwen3.8-27b' })
  await ask('analysis')
  expect(google).toHaveBeenCalledOnce()
})

test('honors retry-after and returns to the preferred model', async () => {
  post.mockRejectedValueOnce({ response: { status: 429, headers: { 'retry-after': '20' } } })
  await ask('quick')
  await ask('quick')
  await vi.advanceTimersByTimeAsync(21000)
  await ask('quick')
  expect(post.mock.calls.map(([, body]: any) => body.model)).toEqual([
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'qwen/qwen3.8-27b',
    'openai/gpt-oss-20b'
  ])
})

test('aborts a stalled attempt before switching', async () => {
  post.mockImplementationOnce(() => new Promise(() => {}))
  const pending = ask('general')
  await vi.advanceTimersByTimeAsync(2701)
  await pending
  expect(post.mock.calls[0][2]?.signal?.aborted).toBe(true)
  expect(post).toHaveBeenCalledTimes(2)
})

test('does not restart cancelled work', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(ask('general', { abortSignal: controller.signal })).rejects.toThrow()
  expect(post).not.toHaveBeenCalled()
  expect(google).not.toHaveBeenCalled()
})

test('keeps required search tools and images on Google', async () => {
  await ask('general', { tools: [{ googleSearch: {} }] })
  await ask('quick', {}, [{ inlineData: { data: 'image' } }])
  expect(post).not.toHaveBeenCalled()
  expect(google).toHaveBeenCalledTimes(2)
})

test('uses the configured Google client when both Groq models fail', async () => {
  post.mockRejectedValue({ response: { status: 503 } })
  const result = await ask('general')
  expect(post).toHaveBeenCalledTimes(2)
  expect(result.candidates[0].content.parts[0].text).toBe('Gemma')
})

test('does not send a blocked response to another model', async () => {
  post.mockResolvedValueOnce({ data: { choices: [{ finish_reason: 'content_filter' }] } })
  await expect(ask('quick')).rejects.toThrow('Content filtered')
  expect(post).toHaveBeenCalledOnce()
  expect(google).not.toHaveBeenCalled()
})

test('routes flat-text JSON classification to Groq with json_object response_format', async () => {
  await generateContentWithPolicy({
    operation: 'classification',
    textMode: 'quick',
    request: {
      contents: [{ text: 'system json prompt' }, { text: '台積電股價' }],
      config: { responseMimeType: 'application/json' }
    }
  })
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.calls[0][1]).toMatchObject({
    model: 'openai/gpt-oss-20b',
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'system json prompt' },
      { role: 'user', content: '台積電股價' }
    ]
  })
  expect(google).not.toHaveBeenCalled()
})

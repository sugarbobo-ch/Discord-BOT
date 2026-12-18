import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import axios from 'axios'
import * as fs from 'node:fs'
import { answerCurrentEvents, UNVERIFIED } from '../../src/utils/gemini/currentEvents'
import { generateContentWithPolicy } from '../../src/utils/gemini/thinkingPolicy'

vi.mock('axios')
vi.mock('node:fs', { spy: true })
vi.mock('../../src/utils/gemini/thinkingPolicy', () => ({ generateContentWithPolicy: vi.fn() }))

const generate = vi.mocked(generateContentWithPolicy)
const post = vi.mocked(axios.post)
const url = 'https://example.org/event'
const report = '甲隊拿下冠軍。'

function response(text: string, source = url, index = 0) {
  return {
    candidates: [
      {
        content: { parts: [{ text }] },
        groundingMetadata: {
          groundingChunks: [{ web: { uri: source } }],
          groundingSupports: [{ segment: { text: report }, groundingChunkIndices: [index] }]
        }
      }
    ]
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('TAVILY_API_KEY', undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('live evidence', () => {
  test('only renders supported segments from the first Google candidate', async () => {
    generate.mockResolvedValue(response(report + '未查證的比分 99:0'))
    const reply = await answerCurrentEvents('今天誰贏了？')
    expect(reply).toContain(report)
    expect(reply).toContain(url)
    expect(reply).not.toContain('99:0')
    expect(post).not.toHaveBeenCalled()
  })

  test.each([
    response('和來源無關'),
    response(report, 'javascript:fake'),
    response(report, url, 1),
    response('UNKNOWN')
  ])('rejects missing or invalid claim support %#', async payload => {
    generate.mockResolvedValue(payload)
    expect(await answerCurrentEvents('今天誰贏了？')).toBe(UNVERIFIED)
  })

  test('cancels a stalled generation and returns a safe answer', async () => {
    vi.useFakeTimers()
    generate.mockImplementation(() => new Promise(() => {}))
    const reply = answerCurrentEvents('今天誰贏了？')
    await vi.advanceTimersByTimeAsync(10001)
    expect(await reply).toBe(UNVERIFIED)
    expect(generate.mock.calls[0][0].request.config.abortSignal.aborted).toBe(true)
  })
})

describe('optional Tavily search', () => {
  beforeEach(() => {
    vi.stubEnv('TAVILY_API_KEY', 'test-only')
    post.mockResolvedValue({
      data: {
        results: [
          { title: '官方賽果', url, content: report, published_date: new Date().toISOString() }
        ]
      }
    })
  })

  test('one basic search and one generation, without Discord IDs or history in the search', async () => {
    generate.mockResolvedValue(response(report + ' [1]'))
    const reply = await answerCurrentEvents('<@123> 今天體育新聞', 'private context')
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0][1]).toMatchObject({
      search_depth: 'basic',
      topic: 'news',
      time_range: 'day',
      query: '今天體育新聞'
    })
    expect(generate).toHaveBeenCalledOnce()
    expect(generate.mock.calls[0][0].request.config.tools).toBeUndefined()
    expect(reply).toContain(url)
    expect(reply).toContain(report)
  })

  test('loads a project key from .env when the process has no override', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('TAVILY_API_KEY', undefined)
    const read = vi.mocked(fs.readFileSync).mockReturnValueOnce('TAVILY_API_KEY=fixture-only')
    generate.mockResolvedValue(response(report + ' [1]'))
    const reply = await answerCurrentEvents('今天誰贏了？')
    expect(read).toHaveBeenCalledWith('.env', 'utf8')
    expect(post.mock.calls[0][2]?.headers?.Authorization).toBe('Bearer fixture-only')
    expect(reply).toContain(url)
  })

  test('retains search links if generation times out after retrieval', async () => {
    vi.useFakeTimers()
    generate.mockImplementation(() => new Promise(() => {}))
    const pending = answerCurrentEvents('體育新聞')
    await vi.advanceTimersByTimeAsync(10001)
    const reply = await pending
    expect(reply).toContain(url)
    expect(reply).toContain('未完成查證')
    expect(reply).not.toContain(report)
    expect(post).toHaveBeenCalledOnce()
    expect(generate.mock.calls[0][0].request.config.abortSignal.aborted).toBe(true)
  })

  test('rejects stale news before calling the model', async () => {
    post.mockResolvedValue({
      data: { results: [{ url, content: report, published_date: '2001-05-01' }] }
    })
    expect(await answerCurrentEvents('今天的新聞')).toBe(UNVERIFIED)
    expect(generate).not.toHaveBeenCalled()
  })

  test('accepts trailing Chinese punctuation and Taipei dates converted from RFC2822', async () => {
    const recent = new Date(Date.now() - 2 * 3600_000)
    const rfcDate = recent.toUTCString()
    const tw = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
      })
        .formatToParts(recent)
        .filter(p => p.type !== 'literal')
        .map(p => [p.type, p.value])
    )
    post.mockResolvedValueOnce({
      data: {
        results: [
          {
            title: '最新快訊',
            url,
            content: '活動吸引 10,000 人參與。',
            published_date: rfcDate
          }
        ]
      }
    })
    const line = `${tw.year}年${tw.month}月${tw.day}日活動吸引 10000 人參與 [1]。`
    generate.mockResolvedValueOnce(response(line))
    const reply = await answerCurrentEvents('今天有什麼新聞？')
    expect(reply).toContain(line)
    expect(reply).toContain(url)
  })

  test.each([
    '甲隊贏了 99 比 0 [1]',
    '沒有標注',
    '[1]。',
    '亂引用 [2]',
    '假網址 https://fake.com [1]',
    'UNKNOWN [1]'
  ])('rejects unsafe output %s', async text => {
    generate.mockResolvedValue(response(text))
    expect(await answerCurrentEvents('今天誰贏了？')).toBe(UNVERIFIED)
  })

  test('does not ask the model to improvise when search fails or returns no hits', async () => {
    post.mockRejectedValueOnce(new Error('429')).mockResolvedValueOnce({ data: { results: [] } })
    expect(await answerCurrentEvents('今天誰贏了？')).toBe(UNVERIFIED)
    expect(await answerCurrentEvents('今天誰贏了？')).toBe(UNVERIFIED)
    expect(generate).not.toHaveBeenCalled()
  })
})

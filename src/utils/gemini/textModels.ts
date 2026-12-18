import axios from 'axios'
import { getAiClient, getApiKey, MODEL_NAME } from './core'
import { withTimeout } from './latency'

export type TextMode = 'quick' | 'general' | 'analysis' | 'grounded'
const QUICK = 'openai/gpt-oss-20b'
const GENERAL = 'qwen/qwen3.8-27b'
const order: Record<TextMode, string[]> = {
  quick: [QUICK, GENERAL, MODEL_NAME],
  general: [GENERAL, QUICK, MODEL_NAME],
  grounded: [GENERAL, QUICK, MODEL_NAME],
  analysis: [MODEL_NAME, GENERAL, QUICK]
}

const cooldown = new Map<string, number>()

// Do not convert images, function results, or tool-dependent requests to plain text.
export function plainTextParts(request: any): string[] | undefined {
  if (request.config?.tools?.length || !Array.isArray(request.contents) || !request.contents.length)
    return
  const flatParts = request.contents.every(
    (p: any) =>
      p &&
      typeof p.text === 'string' &&
      !p.parts &&
      !p.inlineData &&
      !p.functionCall &&
      !p.functionResponse
  )
  if (flatParts) return request.contents.map((p: any) => p.text)
  const parts = request.contents?.[0]?.parts
  if (request.contents.length !== 1 || !Array.isArray(parts) || !parts.length) return
  if (
    parts.some(
      (p: any) => typeof p.text !== 'string' || p.inlineData || p.functionCall || p.functionResponse
    )
  )
    return
  return parts.map((p: any) => p.text)
}

async function groq(
  model: string,
  key: string,
  parts: string[],
  signal: AbortSignal,
  mode: TextMode,
  jsonMode = false
) {
  const messages = parts.map((content, index) => ({
    role: index === 0 && parts.length > 1 ? 'system' : 'user',
    content
  }))
  const { data } = await axios.post(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      model,
      messages,
      reasoning_effort: model === QUICK ? 'low' : mode === 'analysis' ? 'low' : 'none',
      ...(model === QUICK ? { include_reasoning: false } : { reasoning_format: 'hidden' }),
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      max_completion_tokens: mode === 'analysis' ? 2048 : 1200
    },
    { headers: { Authorization: 'Bearer ' + key }, signal, maxRedirects: 0 }
  )
  const choice = data.choices?.[0]
  const text = choice?.message?.content?.trim()
  if (choice?.finish_reason === 'content_filter') throw new Error('Content filtered')
  if (!text || choice.finish_reason === 'length' || /<\/?think>/i.test(text)) {
    throw new Error('Incomplete response')
  }
  return { candidates: [{ content: { parts: [{ text }] } }] }
}

// One attempt per model. The caller's deadline covers the entire chain.
export async function generateText(mode: TextMode, request: any, parts: string[], key: string) {
  const parent: AbortSignal | undefined = request.config?.abortSignal
  for (const model of order[mode]) {
    parent?.throwIfAborted()
    if ((cooldown.get(model) ?? 0) > Date.now()) continue
    if (model === MODEL_NAME && !getApiKey()) continue
    const budget = mode === 'analysis' && model !== MODEL_NAME ? 5500 : mode === 'quick' ? 2200 : 2700
    const controller = new AbortController()
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
    const started = Date.now()
    try {
      const jsonMode = request.config?.responseMimeType === 'application/json'
      const result = await withTimeout(async () => {
        if (model !== MODEL_NAME) return groq(model, key, parts, signal, mode, jsonMode)
        return getAiClient().models.generateContent({
          ...request,
          config: { ...request.config, abortSignal: signal }
        })
      }, budget)
      console.log('[TextModel]', model, 'ok', Date.now() - started)
      return result
    } catch (error: any) {
      parent?.throwIfAborted()
      const status = error.response?.status ?? error.status
      const detail = status ?? error.code ?? error.message ?? 'failed'
      console.warn('[TextModel]', model, detail, Date.now() - started)
      if (error.message === 'Content filtered') throw error
      const timedOut = error.message === 'Operation deadline exceeded.'
      if (timedOut || status === 429 || status >= 500 || status === 401 || status === 403) {
        const seconds = Number(error.response?.headers?.['retry-after'])
        const wait = seconds > 0 ? seconds : status === 429 ? 60 : 15
        cooldown.set(model, Date.now() + wait * 1000)
      }
    } finally {
      controller.abort()
    }
  }
  throw Object.assign(new Error('No available text model'), { status: 503, allModelsFailed: true })
}

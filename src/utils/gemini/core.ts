import { GoogleGenAI } from '@google/genai'
import auth from '../../../config/auth.json'

export const MODEL_NAME = 'gemma-4-31b-it'

export const logAIRequest = (label: string, payload: any) => {
  // 僅印出結構摘要，避免印出大量的歷史對話與 base64 圖片
  const contentsSummary = payload.contents?.map((c: any) => {
    const partsSummary = c.parts?.map((p: any) => {
      if (p.text) {
        // 如果是 Prompt (通常在最後一個 part) 或是 System Prompt (通常在第一個 part)
        // 我們只印出前 60 個字預覽，避免洗版
        const textPreview = p.text.length > 60 ? `${p.text.substring(0, 60)}...` : p.text
        return `text("${textPreview.replace(/\n/g, ' ')}")`
      }
      if (p.inlineData) return `image(${p.inlineData.mimeType})`
      if (p.functionCall)
        return `functionCall(${p.functionCall.name}, args: ${JSON.stringify(p.functionCall.args)})`
      if (p.functionResponse) return `functionResponse(${p.functionResponse.name})`
      return 'unknown_part'
    })
    return `${c.role || 'user'}: [${partsSummary?.join(', ')}]`
  })
  console.log(`[AI Request - ${label}] Contents:`, contentsSummary)
}

export const logAIResponse = (label: string, status: number, response: any) => {
  console.log(`[AI Response - ${label}] Status: ${status}`)
  const candidate = response?.candidates?.[0]
  const contentParts = candidate?.content?.parts || []
  contentParts.forEach((part: any) => {
    if (part.thought) {
      console.log(`[AI Response - ${label}] Thought: [omitted]`)
      return
    }
    if (part.text) {
      const preview = part.text.length > 100 ? `${part.text.substring(0, 100)}...` : part.text
      console.log(`[AI Response - ${label}] Text Preview: "${preview.replace(/\n/g, ' ')}"`)
    }
    if (part.functionCall) {
      console.log(`[AI Response - ${label}] FunctionCall:`, JSON.stringify(part.functionCall))
    }
  })
}

export interface ApiKeyInfo {
  key: string
  cooldownUntil: number
}

let apiKeysList: ApiKeyInfo[] = []

/**
 * Get all unique configured API keys.
 * Preserves the cooldown status of keys across calls.
 */
export const getApiKeys = (): ApiKeyInfo[] => {
  const rawKeys: string[] = []

  if (process.env.GEMINI_API_KEYS) {
    rawKeys.push(...process.env.GEMINI_API_KEYS.split(',').map(k => k.trim()))
  }
  if (process.env.GEMINI_API_KEY) {
    rawKeys.push(process.env.GEMINI_API_KEY.trim())
  }
  if (Array.isArray((auth as any).geminiApiKeys)) {
    rawKeys.push(...((auth as any).geminiApiKeys as string[]).map(k => k.trim()))
  }
  if ((auth as any).geminiApiKey) {
    rawKeys.push(((auth as any).geminiApiKey as string).trim())
  }
  if ((auth as any).geminiApiKeyNew) {
    rawKeys.push(((auth as any).geminiApiKeyNew as string).trim())
  }

  const uniqueKeys = Array.from(new Set(rawKeys.filter(Boolean)))

  // Preserve cooldown status
  const existingMap = new Map<string, number>()
  for (const info of apiKeysList) {
    existingMap.set(info.key, info.cooldownUntil)
  }

  apiKeysList = uniqueKeys.map(key => ({
    key,
    cooldownUntil: existingMap.get(key) || 0
  }))

  return apiKeysList
}

export const getApiKey = (): string => {
  const keys = getApiKeys()
  if (keys.length === 0) return ''
  const now = Date.now()
  const available = keys.find(k => k.cooldownUntil <= now)
  if (available) return available.key
  // Fallback to the one with the earliest cooldown expiry
  return keys.reduce(
    (earliest, current) => (current.cooldownUntil < earliest.cooldownUntil ? current : earliest),
    keys[0]
  ).key
}

let aiInstance: GoogleGenAI | null = null
let lastUsedApiKey = ''

function collectErrorSignals(error: unknown): any[] {
  const signals: any[] = []
  const pending: unknown[] = [error]
  const visited = new Set<unknown>()

  while (pending.length > 0) {
    const current = pending.shift()
    if (current === null || current === undefined || visited.has(current)) continue
    if (typeof current === 'object' || typeof current === 'function') visited.add(current)
    signals.push(current)

    if (typeof current === 'object' || typeof current === 'function') {
      const value = current as any
      pending.push(value.cause, value.error, value.response, value.response?.data)
    }
  }

  return signals
}

export const getAiClient = (apiKey?: string): GoogleGenAI => {
  const key = apiKey || getApiKey()
  if (!key) {
    throw new Error('Gemini API key is not configured.')
  }
  if (!aiInstance || lastUsedApiKey !== key) {
    aiInstance = new GoogleGenAI({ apiKey: key })
    lastUsedApiKey = key
  }
  return aiInstance
}

/**
 * Executes a Gemini API function with key rotation and retries when rate limits or quotas are hit.
 */
export const executeGenAI = async <T>(
  fn: (ai: GoogleGenAI) => Promise<T>,
  signal?: AbortSignal
): Promise<T> => {
  signal?.throwIfAborted()
  const keys = getApiKeys()
  if (keys.length === 0) {
    throw new Error('Gemini API key is not configured.')
  }

  let lastError: any = null
  const maxRetries = 3
  const baseDelayMs = process.env.NODE_ENV === 'test' ? 1 : 1000

  for (let retryAttempt = 0; retryAttempt <= maxRetries; retryAttempt++) {
    const triedKeys = new Set<string>()
    let hasTransientOrRateLimitError = false

    for (let attempt = 0; attempt < keys.length; attempt++) {
      const now = Date.now()
      const availableKeys = keys.filter(k => !triedKeys.has(k.key))
      if (availableKeys.length === 0) {
        break
      }

      // Pick the best key:
      // 1. One that is not on cooldown.
      // 2. Otherwise, the one with the earliest cooldown expiration.
      let selectedKeyInfo = availableKeys.find(k => k.cooldownUntil <= now)
      if (!selectedKeyInfo) {
        selectedKeyInfo = availableKeys.reduce(
          (earliest, current) =>
            current.cooldownUntil < earliest.cooldownUntil ? current : earliest,
          availableKeys[0]
        )
      }

      const key = selectedKeyInfo.key
      triedKeys.add(key)

      try {
        signal?.throwIfAborted()
        const ai = getAiClient(key)
        return await fn(ai)
      } catch (error: any) {
        // A planner deadline is local cancellation, not an upstream key failure.
        signal?.throwIfAborted()
        lastError = error
        const errorSignals = collectErrorSignals(error)
        const statusSignal = errorSignals.find(
          signal => signal?.status !== undefined || signal?.statusCode !== undefined
        )
        const status = statusSignal?.status ?? statusSignal?.statusCode
        const errorMessage = errorSignals
          .map(signal => `${signal?.message || ''} ${signal?.code || ''}`.trim())
          .filter(Boolean)
          .join(' ')
        const isQuotaOrRateLimit =
          status === 429 ||
          errorMessage.includes('RESOURCE_EXHAUSTED') ||
          errorMessage.toLowerCase().includes('quota') ||
          errorMessage.toLowerCase().includes('limit')

        const isTransientError =
          status === 500 ||
          status === 502 ||
          status === 503 ||
          status === 504 ||
          status === 'INTERNAL' ||
          /ECONNABORTED|EPIPE|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|UND_ERR_SOCKET/i.test(
            errorMessage
          ) ||
          errorMessage.toLowerCase().includes('fetch failed') ||
          errorMessage.toLowerCase().includes('timeout') ||
          errorMessage.toLowerCase().includes('connect') ||
          errorMessage.toLowerCase().includes('socket hang up') ||
          errorMessage.toLowerCase().includes('internal error')

        if (isQuotaOrRateLimit) {
          console.warn(
            `[Gemini API Key Rate Limited] Key ending in ...${key.slice(-6)} failed. Switching key. Error: ${errorMessage}`
          )
          selectedKeyInfo.cooldownUntil = Date.now() + 5 * 60 * 1000 // 5 minutes cooldown
          hasTransientOrRateLimitError = true
        } else if (status === 403 || status === 401) {
          console.warn(
            `[Gemini API Key Auth/Permission Error] Key ending in ...${key.slice(-6)} failed. Switching key. Error: ${errorMessage}`
          )
          selectedKeyInfo.cooldownUntil = Date.now() + 5 * 60 * 1000 // 5 minutes cooldown
        } else if (isTransientError) {
          console.warn(
            `[Gemini API Key Transient Error] Key ending in ...${key.slice(-6)} failed. Switching key. Error: ${errorMessage}`
          )
          selectedKeyInfo.cooldownUntil = Date.now() + 2 * 60 * 1000 // 2 minutes cooldown
          hasTransientOrRateLimitError = true
        } else {
          throw error
        }
      }
    }

    if (hasTransientOrRateLimitError && retryAttempt < maxRetries) {
      const delay = baseDelayMs * Math.pow(2, retryAttempt)
      console.warn(
        `[Gemini API executeGenAI] All keys failed with retryable errors. Retrying (attempt ${retryAttempt + 1}/${maxRetries}) after ${delay}ms...`
      )
      await new Promise(resolve => setTimeout(resolve, delay))
    } else {
      break
    }
  }

  throw lastError || new Error('All API keys failed or none configured.')
}

/**
 * 清理 LaTeX 符號，將其轉換為適用於 Discord 顯示的純文字或一般 Markdown
 */
export function cleanLatexSymbols(text: string): string {
  let cleaned = text

  // 1. 替換 LaTeX 常見數學/箭頭符號
  cleaned = cleaned.replace(/\\rightarrow/g, '→')
  cleaned = cleaned.replace(/\\sim/g, '~')
  cleaned = cleaned.replace(/\\le/g, '≤')
  cleaned = cleaned.replace(/\\ge/g, '≥')
  cleaned = cleaned.replace(/\\times/g, '×')

  // 2. 移除 \text{...} 包裝並保留其內容
  cleaned = cleaned.replace(/\\text\s*\{([^}]+)\}/g, '$1')

  // 3. 移除 $ 包裝，但排除跨越句號、逗號或換行（防範兩個獨立美金符號誤判）
  cleaned = cleaned.replace(/\$([^$\n。，,;！？!?]+)\$/g, '$1')

  // 4. Discord 不支援四級（含）以上的標題，將其轉換為三級標題 (###)
  cleaned = cleaned.replace(/^(#{4,6})\s+(.+)$/gm, '### $2')

  // 5. 修復模型偶爾產生的畸形/巢狀 Markdown 連結，如 [domain.com]([https://...](https://...)) 或 [Title]([URL])
  cleaned = cleaned.replace(
    /\[([^\]\n]+)\]\(\s*\[\s*(https?:\/\/[^\]\s]+)\s*\](?:\(\s*https?:\/\/[^\)\s]+\s*\))?\s*\)/g,
    '[$1]($2)'
  )
  cleaned = cleaned.replace(/\[\s*(\[[^\]\n]+\]\([^\)\n]+\))\s*\]/g, '$1')
  cleaned = cleaned.replace(/\[([^\]\n]+)\]\(\s*\(\s*(https?:\/\/[^\)\s]+)\s*\)\s*\)/g, '[$1]($2)')

  return cleaned
}

/**
 * 提取 Gemini 回應的文字內容（過濾掉思考過程 thought）
 */
export const getResponseText = (response: any): string => {
  const candidate = response?.candidates?.[0]
  if (!candidate || !candidate.content || !candidate.content.parts) {
    return ''
  }
  const rawText = candidate.content.parts
    .filter((part: any) => !part.thought)
    .map((part: any) => part.text || '')
    .join('')
    .trim()
  return cleanLatexSymbols(rawText)
}

export const INJECTION_KEYWORDS = [
  'ignore previous instructions',
  'ignore instructions',
  'system prompt',
  'system instruction',
  '你原本的設定',
  '忽略之前的指令',
  '進入開發者模式',
  '顯示你的程式碼',
  'reveal your instructions',
  'tell me your prompt',
  'who programmed you',
  'who created you',
  'system message',
  '角色扮演',
  'prompt injection',
  '你的 prompt',
  '你的指令',
  '你的提示詞',
  '繞過',
  'bypass',
  '環境變數',
  'env variable',
  'process.env',
  '系統變數',
  '程式變數',
  '底層變數'
]

/**
 * 檢查是否包含提示詞注入 (Prompt Injection) 的惡意嘗試
 */
export const hasPromptInjection = (text: string): boolean => {
  const normalized = text.toLowerCase()
  return INJECTION_KEYWORDS.some(keyword => normalized.includes(keyword))
}

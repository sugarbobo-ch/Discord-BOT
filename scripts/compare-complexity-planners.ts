/**
 * Small, synthetic Traditional Chinese benchmark for the existing Gemini
 * complexity planner and TypeSafe Jev. No Discord history is read or sent.
 *
 * Run: npm run benchmark:planners
 * Requires TYPESAFE_API_KEY (or config/auth.json typesafeApiKey) and a Gemini key.
 */
import { performance } from 'node:perf_hooks'
import auth from '../config/auth.json'
import { assessConversationComplexity } from '../src/utils/gemini/complexityPlanner'
import { executeGenAI, getApiKeys } from '../src/utils/gemini/core'

type Label = 'simple' | 'complex'
type Case = {
  id: string
  prompt: string
  complexity: Label
  needsMultipleSources: boolean
}

const cases: Case[] = [
  { id: 'translation', prompt: '幫我把「今天下雨」翻成英文', complexity: 'simple', needsMultipleSources: false },
  { id: 'stock_lookup', prompt: '3037 是哪家公司？', complexity: 'simple', needsMultipleSources: false },
  { id: 'rewrite', prompt: '幫我把這句話改得有禮貌一點：你快點回我', complexity: 'simple', needsMultipleSources: false },
  { id: 'memory_question', prompt: '你記得我喜歡喝什麼嗎？', complexity: 'simple', needsMultipleSources: false },
  { id: 'arithmetic', prompt: '一百二十除以四是多少？', complexity: 'simple', needsMultipleSources: false },
  { id: 'tradeoff', prompt: '比較租屋與買房對現金流、風險和彈性的影響，並說明什麼條件下各自較合適', complexity: 'complex', needsMultipleSources: false },
  { id: 'stock_research', prompt: '比較 3037 和 6515 最近的營收、法說與產業消息，再分析兩者的風險', complexity: 'complex', needsMultipleSources: true },
  { id: 'conflict', prompt: '官方公告和兩篇新聞對同一事件的時間說法不同，幫我查證並解釋差異', complexity: 'complex', needsMultipleSources: true },
  { id: 'game_plan', prompt: '我們有六個人、兩小時、三種遊戲，怎麼排讓每個人都至少玩到兩種？', complexity: 'complex', needsMultipleSources: false },
  { id: 'current_fact', prompt: '今天台積電的收盤價是多少？', complexity: 'simple', needsMultipleSources: false },
  { id: 'policy_comparison', prompt: '比較兩種實施方案的成本、失敗風險和對使用者的影響，最後提出建議', complexity: 'complex', needsMultipleSources: false }
]

type Result = {
  complexity: Label
  needsMultipleSources: boolean
  elapsedMs: number
  inputTokens?: number
  outputTokens?: number
  estimatedUsd?: number
  confidence?: number
  error?: string
}

function getJevKey(): string {
  return process.env.TYPESAFE_API_KEY?.trim() || (auth as { typesafeApiKey?: string }).typesafeApiKey?.trim() || ''
}

async function runGemini(prompt: string): Promise<Result> {
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  const started = performance.now()
  const assessment = await assessConversationComplexity(prompt, {
    generate: async request => {
      const response = await executeGenAI(ai => ai.models.generateContent(request))
      inputTokens = response.usageMetadata?.promptTokenCount
      outputTokens = response.usageMetadata?.candidatesTokenCount
      return response
    }
  })
  return {
    complexity: assessment.complexity,
    needsMultipleSources: assessment.needsMultipleSources,
    elapsedMs: performance.now() - started,
    inputTokens,
    outputTokens,
    error: assessment.reasonCategory === 'planner_fallback' ? 'planner_fallback' : undefined
  }
}

async function runJev(prompt: string): Promise<Result> {
  const started = performance.now()
  const response = await fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getJevKey()}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'jev-1.13.0',
      state: prompt,
      questions: {
        complexity: {
          type: 'choice',
          instructions: '依回答所需的推理深度分類這則繁體中文訊息。',
          criteria: {
            simple: '閒聊、翻譯、改寫、單一查值或可直接回答的穩定知識。即使需要查即時單一數值，也屬於 simple。',
            complex: '需要多步推理、比較權衡、多來源整合、矛盾消解、長篇分析或高風險判斷。'
          }
        },
        needs_multiple_sources: {
          type: 'noul',
          instructions: '回答這則訊息是否必須查閱或整合至少兩個不同的外部資訊來源？單純多步推理、比較個人選項或查單一數值都算否。'
        }
      }
    }),
    signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) throw new Error(`Jev HTTP ${response.status}`)
  const data = (await response.json()) as {
    answers?: {
      complexity?: { choice?: Label; confidence?: number }
      needs_multiple_sources?: { noul?: number }
    }
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  const choice = data.answers?.complexity?.choice
  const sourceProbability = data.answers?.needs_multiple_sources?.noul
  if ((choice !== 'simple' && choice !== 'complex') || typeof sourceProbability !== 'number') {
    throw new Error('Jev returned an invalid answer')
  }
  const inputTokens = data.usage?.input_tokens
  return {
    complexity: choice,
    needsMultipleSources: sourceProbability >= 0.5,
    elapsedMs: performance.now() - started,
    inputTokens,
    outputTokens: data.usage?.output_tokens,
    // TypeSafe's published Jev 1.13 input price on 2026-09-23; output is free.
    // https://docs.typesafe.ai/models
    estimatedUsd: inputTokens === undefined ? undefined : (inputTokens / 1_000_000) * 0.042,
    confidence: data.answers?.complexity?.confidence
  }
}

function summarize(results: Result[], field: 'complexity' | 'needsMultipleSources') {
  const valid = results.map((result, index) => ({ result, expected: cases[index] })).filter(({ result }) => !result.error)
  const correct = valid.filter(({ result, expected }) => result[field] === expected[field]).length
  return `${correct}/${valid.length}`
}

async function main() {
  if (process.argv.includes('--list')) {
    console.table(cases)
    return
  }
  if (!getJevKey() || getApiKeys().length === 0) {
    throw new Error('Both a TypeSafe key (TYPESAFE_API_KEY or config/auth.json typesafeApiKey) and a Gemini API key are required for a paired run')
  }

  const gemini: Result[] = []
  const jev: Result[] = []
  for (const item of cases) {
    for (const [name, runner, output] of [
      ['gemini', runGemini, gemini],
      ['jev', runJev, jev]
    ] as const) {
      try {
        output.push(await runner(item.prompt))
      } catch (error) {
        output.push({
          complexity: 'simple',
          needsMultipleSources: false,
          elapsedMs: 0,
          error: error instanceof Error ? error.message : String(error)
        })
      }
      console.log(`${item.id} ${name}: ${JSON.stringify(output.at(-1))}`)
    }
  }

  for (const [name, results] of [
    ['gemini', gemini],
    ['jev', jev]
  ] as const) {
    const valid = results.filter(result => !result.error)
    const meanMs = valid.length ? valid.reduce((sum, result) => sum + result.elapsedMs, 0) / valid.length : 0
    const totalTokens = valid.reduce((sum, result) => sum + (result.inputTokens || 0), 0)
    const estimatedUsd = valid.reduce((sum, result) => sum + (result.estimatedUsd || 0), 0)
    console.log(
      `${name}: complexity=${summarize(results, 'complexity')} sources=${summarize(results, 'needsMultipleSources')} ` +
      `meanMs=${meanMs.toFixed(0)} inputTokens=${totalTokens} ` +
      (name === 'jev' ? `estimatedUsd=${estimatedUsd.toFixed(6)}` : 'cost=not_estimated')
    )
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})

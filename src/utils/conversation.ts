/**
 * The conversation router deliberately knows nothing about Discord or Gemini.
 * Callers provide message metadata, and this module returns the messages that
 * belong to the current conversational thread.
 */

import { COMMON_STOCK_MAP, NICKNAME_MAP, taiwanStockMap } from './stock'

export interface ConversationMessage {
  id: string
  authorId: string
  content: string
  /** Unix timestamp in milliseconds. */
  timestamp: number
  replyToId?: string | null
  mentionUserIds?: readonly string[]
  /** Caller-supplied canonical entity IDs, e.g. `stock:TWSE:6515`. */
  entityKeys?: readonly string[]
}

export interface ConversationEdgeScore {
  messageId: string
  total: number
  explicitReply: number
  directMention: number
  entityOverlap: number
  semanticSimilarity: number
  sameSpeakerContinuation: number
  temporalProximity: number
  conflictingEntity: number
}

export interface ConversationRoutingOptions {
  /** Current time in milliseconds. Defaults to the current message timestamp. */
  now?: number
  /** Minimum score for an implicit link. Explicit replies always link. */
  minScore?: number
}

export interface ConversationRoutingResult {
  /** Stable for the selected root while the root remains in the candidate set. */
  threadId: string
  parentId: string | null
  selectedMessages: ConversationMessage[]
  droppedMessages: ConversationMessage[]
  scores: ConversationEdgeScore[]
}

export type DialogueAct =
  | 'question'
  | 'statement'
  | 'agreement'
  | 'disagreement'
  | 'correction'
  | 'backchannel'
  | 'request_action'

export type CallerIntent =
  | 'ask_stock_fact'
  | 'ask_analysis'
  | 'current_events'
  | 'ask_memory'
  | 'correct_bot'
  | 'casual_chat'
  | 'no_ai_request'

export interface CallerIntentAnalysis {
  addresseeIds: string[]
  dialogueAct: DialogueAct
  intent: CallerIntent
  entityKeys: string[]
  needsExternalFact: boolean
  confidence: number
}

export interface CallerIntentOptions {
  addresseeIds?: readonly string[]
  entityKeys?: readonly string[]
}

const DEFAULT_MIN_SCORE = 1.5
const SEMANTIC_SIGNAL_THRESHOLD = 0.08

const WEIGHTS = {
  explicitReply: 4,
  directMention: 2.5,
  entityOverlap: 1.5,
  semanticSimilarity: 1.2,
  sameSpeakerContinuation: 0.8,
  temporalProximity: 0.6,
  conflictingEntity: -2
} as const

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'be',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'me',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'what',
  'with',
  'you',
  'your',
  '的',
  '了',
  '嗎',
  '呢',
  '啊',
  '喔',
  '我',
  '你',
  '他',
  '她',
  '它',
  '是',
  '在',
  '有',
  '和',
  '與',
  '請',
  '這',
  '那',
  '一下',
  '波波',
  'bobo'
])

const NON_ENTITY_TICKERS = new Set([
  'AI',
  'OK',
  'NO',
  'YES',
  'THE',
  'THIS',
  'THAT',
  'HTTP',
  'HTTPS',
  'URL',
  'USD',
  'TWD',
  'TW',
  'TWO'
])

const CORRECTION_PATTERN =
  /(?<!是)不是|不對|錯了|搞錯|更正|糾正|修正|應該是|記錯|講錯|弄錯|不要把|別把/i
const MEMORY_PATTERN = /記憶|記得|忘記|忘了|我的紀錄|我的記錄|之前跟你說|你還記得|回憶/i
const STOCK_ANALYSIS_PATTERN =
  /分析|走勢|趨勢|目標價|前景|展望|會漲|會跌|買|賣|進場|退場|停損|停利|合理價|爆發|成長|怎麼看/i
const FINANCIAL_CONTEXT =
  /股票|股價|個股|台股|美股|持股|買在|漲停|跌停|法說|財報|目標價|開盤|收盤|融資|融券|除權息|填息|投顧|套牢|做多|做空|軋空|加權指數|大盤指數|\b(?:ETF|ADR|stock|ticker)\b/i
const STOCK_ACTION =
  /走勢|行情|現價|報價|前景|投資|進場|退場|加碼|減碼|停利|停損|獲利|看多|看空|漲|跌|買|賣|分析|多少錢|怎麼看/
const TRANSFORM =
  /^(?:波波[，, ]*)?(?:請|麻煩)?(?:幫我|給我)?(?:翻譯|翻成|改寫|潤飾|校對|把.+(?:翻成|翻譯|改寫|譯成)|寫一[篇首段封])|^(?:translate|rewrite|proofread)\b/i
const NEWS = /新聞|快訊|頭條|新消息|時事|公告|最新財報|最近財報/
const SEARCH_REQUEST = /(?:幫我|請|麻煩)(?:上網)?查(?:一下)?|事實查核|(?:上網|網路|連網)(?:查|搜|找)|查證|搜尋/
const LIVE_FACT = [
  NEWS, SEARCH_REQUEST,
  /最新|即時|實時|剛發生|現任|總統是誰|市長是誰|新版本|新角色|改版|即將上映|開賣/,
  /停電|颱風假|空氣品質|天氣(?!真的|真|很|好好)|會下雨|紫外線指數|氣溫|地震速報|停班停課|停駛|路況|災情/,
  /現價|匯率|油價|幣價|比分|戰況|賽果|誰贏|新賽季|賽況|賽程|戰績|幾比幾|幾點開打/,
  /\b(?:latest|current|news|today|weather|live score)\b/i
]
const RECENT =
  /今天|今日|明天|昨天|昨晚|今晚|現在|目前|剛剛|剛才|最近|近期|這[週周個月]|本週|今年|這幾天|近況/
const SOCIAL =
  /(?:你|我|大家)(?:剛才|剛剛)(?:看到|看見|說|講|問|聊)|吃飽|吃了沒|在幹嘛|在做什麼|過得怎|心情|你好嗎|陪我聊|你忙|你在嗎|我喜歡|我覺得|天氣(?:真的|真|很|好好)/
const BOT_OR_SELF_CHAT =
  /(?:^|[，,、\s])你(?:現在|目前|今天|最近|剛剛|剛才|已經|升級|改版|用|是|變|會|能|有|好嗎|還好)|(?:你是|波波是)(?:什麼|哪個|哪款|啥)(?:模型|版本|AI|ai)|(?:我|我們)(?:今天|今晚|明天|現在|最近|這幾天)(?:要|該)?(?:吃什麼|做什麼|幹嘛|怎麼辦|去哪|好累|睡不好|要不要)|^(?:今天|今晚|明天|中午|晚上)?(?:要)?吃什麼[？?！!。]*$/i
const BROAD_MARKET =
  /美股|台股|大盤|股市|那斯達克|納斯達克|道瓊|標普|費半|加權指數|日股|韓股|陸股|港股/i
const MARKET_EVENT_QUERY =
  /為什麼|為何|怎麼|發生什麼|原因|新聞|消息|大漲|大跌|暴漲|暴跌|V轉|V了|翻紅|翻黑|崩|噴|反彈|跳水|拉回|重挫|狂飆/i
const NO_SEARCH = /(?:不要|不用|別|禁止)(?:再)?(?:上網|連網|搜尋|查網路)|do not search/i

function cleanStockSubject(text: string): string {
  return text
    .replace(/^(波波|bobo)\s*[,，:：]?\s*/i, '')
    .replace(/(?<![買賣多空砍])\s*[,，]?\s*(波波|bobo)[?？!！.。]*$/i, '')
}

function hasSpecificStockTarget(text: string, entityKeys: string[]): boolean {
  const subject = cleanStockSubject(text)
  if (!subject || /手機|平板|筆電|iPhone|航班|機票|水果|食譜|糕點/i.test(subject)) return false
  if (Object.hasOwn(taiwanStockMap, subject) || Object.hasOwn(COMMON_STOCK_MAP, subject))
    return true
  const ticker = entityKeys.some(
    key =>
      key.startsWith('stock:') &&
      !/^(?:NBA|MLB|NHL|NFL|LOL|GPT|CPU|GPU|USD|TWD|JPY|EUR|BTC|ETH|UFC|FIFA|FGO|CSGO|ETF|ADR)$/.test(
        key.slice(6)
      )
  )
  if (ticker) return true
  if (/台積|聯發|仁寶|鴻海|緯穎|群創|聯電|日月光|南亞科|緯創|華邦電|欣興|美光|輝達/.test(subject))
    return true
  const upper = subject.toUpperCase()
  return [COMMON_STOCK_MAP, NICKNAME_MAP, taiwanStockMap].some(map =>
    Object.keys(map).some(name => name.length >= 2 && upper.includes(name.toUpperCase()))
  )
}

function hasStockContext(text: string, entityKeys: string[]): boolean {
  if (BROAD_MARKET.test(text) && MARKET_EVENT_QUERY.test(text) && !hasSpecificStockTarget(text, entityKeys)) {
    return false
  }
  if (FINANCIAL_CONTEXT.test(text)) return true
  const subject = cleanStockSubject(text)
  if (!subject || /手機|平板|筆電|iPhone|航班|機票|水果|食譜|糕點/i.test(subject)) return false
  if (Object.hasOwn(taiwanStockMap, subject) || Object.hasOwn(COMMON_STOCK_MAP, subject))
    return true
  const ticker = entityKeys.some(
    key =>
      key.startsWith('stock:') &&
      !/^(?:NBA|MLB|NHL|NFL|LOL|GPT|CPU|GPU|USD|TWD|JPY|EUR|BTC|ETH|UFC|FIFA|FGO|CSGO)$/.test(
        key.slice(6)
      )
  )
  const named = /台積|聯發|仁寶|鴻海|緯穎|群創|聯電|日月光|南亞科|緯創|華邦電|欣興|美光|輝達/.test(
    subject
  )
  if ((ticker || named) && /代號|代碼|價格|多少|風險|合理價|展望/.test(subject)) return true
  if (named && /行情|報價|多少|幾塊/.test(subject)) return true
  if (!STOCK_ACTION.test(subject)) return false
  if (ticker || named) return true
  const upper = subject.toUpperCase()
  return [COMMON_STOCK_MAP, NICKNAME_MAP, taiwanStockMap].some(map =>
    Object.keys(map).some(name => name.length >= 2 && upper.includes(name.toUpperCase()))
  )
}

export function isStockIntent(intent: CallerIntent): boolean {
  return intent === 'ask_stock_fact' || intent === 'ask_analysis'
}

export function chatRoute(prompt: string, analysis: CallerIntentAnalysis) {
  const stock = isStockIntent(analysis.intent)
  const current = analysis.intent === 'current_events'
  const transform = TRANSFORM.test(prompt.trim())
  const memory =
    analysis.intent === 'ask_memory' ||
    (!current && !transform && /我的偏好|依照我|根據我|之前我|我之前|我的持股/.test(prompt))
  const plan =
    !stock &&
    !current &&
    !memory &&
    !transform &&
    (prompt.length > 180 ||
      /比較|分析|權衡|推理|推導|評估|優缺點|證據|差異|詳細說明|規劃/.test(prompt))
  const images =
    /圖片|照片|截圖|這張|那張|圖中|這圖|圖裡|上圖|附圖|看圖|\b(?:image|photo|screenshot|picture)\b/i.test(
      prompt
    )
  const followUp =
    /這個|那個|這樣|那樣|這件|那件|這是|那是|剛才|剛剛|前面|上面|之前|剛說|他|她|它|那麼|^那|繼續|再說|剛提|上次|剛提到|怎麼辦|為什麼[？?]?$|真的嗎|一樣|上一|剛那|剛的|這段|那段|這句|那句|翻譯一下|^(?:翻譯|改寫|翻成.+?文)[？?！!。]*$/.test(
      prompt
    )
  return {
    stock,
    current,
    plan,
    memory,
    images,
    searchAllowed: !NO_SEARCH.test(prompt),
    fast: !plan && !memory && !images && analysis.intent === 'casual_chat',
    writeMemory:
      !transform && (stock || (analysis.dialogueAct === 'statement' && /我|本人/.test(prompt))),
    history: followUp || images || memory || stock || plan || analysis.intent === 'correct_bot'
  }
}

const REQUEST_PATTERN = /幫我|請問|請|查一下|找一下|算一下|告訴我|能不能|可以幫/i
const AGREEMENT_PATTERN =
  /^(?:好|對|對啊|沒錯|同意|可以|行|嗯|恩|算|了解|收到|笑死|哈哈)[！!。．.、，, ]*$/i
const BACKCHANNEL_PATTERN = /^(?:嗯嗯|喔喔|哦哦|原來如此|真的假的|蛤|欸|哈哈哈)[！!。．.、，, ]*$/i

function addUnique(values: string[], value: string): void {
  if (value && !values.includes(value)) values.push(value)
}

function normalizeEntityKey(value: string): string {
  const normalized = value.trim().toLowerCase()
  const stockValue = normalized.replace(/^stock:/, '')
  const canonicalTaiwanStockMatch = stockValue.match(/^(?:twse|tpex):(\d{4,6})$/i)
  if (canonicalTaiwanStockMatch) return `stock:${canonicalTaiwanStockMatch[1]}`
  const stockMatch = stockValue.match(/^(\d{4,6})(?:\.(?:tw|two))?$/i)
  if (stockMatch) return `stock:${stockMatch[1]}`

  const usTickerMatch = stockValue.match(/^([a-z]{2,5})(?:\.(?:tw|two))?$/i)
  if (usTickerMatch) return `stock:${usTickerMatch[1].toUpperCase()}`

  return normalized.startsWith('entity:') ? normalized : `entity:${normalized}`
}

/** Extract Discord user IDs from the normal `<@id>` and nickname `<@!id>` forms. */
export function extractMentionUserIds(content: string): string[] {
  const result: string[] = []
  for (const match of content.matchAll(/<@!?(\d+)>/g)) {
    addUnique(result, match[1])
  }
  return result
}

const UNIT_OR_DATE_SUFFIX_PATTERN =
  /^(?:年|月|日|號|元|塊|樓|點|分|秒|人|位|個|隻|條|張|篇|本|倍|%|目標價|EPS|營收|財報|Q[1-4]|H[1-2]|上半年|下半年|季度|預估|預測)/i
const DATE_OR_MONEY_PREFIX_PATTERN = /(?:西元|民國|第|約|共|總共|花費|花了|門票|房號|編號)\s*$/

/**
 * Extract entity-shaped tokens without making a network request or consulting
 * an LLM. Named entities can be supplied through `entityKeys` when a domain
 * adapter has a stronger canonical lookup.
 */
export function extractConversationEntityKeys(content: string): string[] {
  const result: string[] = []
  for (const match of content.matchAll(/\b(\d{4,6})(?:[A-Za-z])?(?:\.(?:TW|TWO))?\b/gi)) {
    const rawNumber = match[1]
    const fullMatch = match[0]
    const matchIndex = match.index ?? 0
    const textAfter = content.slice(matchIndex + fullMatch.length).trimStart()
    const textBefore = content.slice(0, matchIndex).trimEnd()

    // Check if the number is followed by common unit/date/quantity words
    const hasUnitSuffix = UNIT_OR_DATE_SUFFIX_PATTERN.test(textAfter)
    const hasPrefix = DATE_OR_MONEY_PREFIX_PATTERN.test(textBefore)

    // If it has explicit stock extension like .TW/.TWO, always accept
    const hasExplicitExtension = /\.(?:TW|TWO)$/i.test(fullMatch)

    if (!hasExplicitExtension) {
      if (hasUnitSuffix || hasPrefix) {
        continue
      }
      // Common 4-digit years (e.g. 1999, 2024, 2025, 2026, 2030) when attached to temporal context or without stock action
      if (/^(?:19\d{2}|202[0-9]|203[0-9])$/.test(rawNumber)) {
        if (textBefore.endsWith('的') || textBefore.endsWith('在') || !/(?:買|賣|多|空|股|張|線|跌|漲)/.test(content)) {
          continue
        }
      }
    }

    addUnique(result, normalizeEntityKey(`stock:${rawNumber}`))
  }

  for (const match of content.matchAll(/\b([A-Z]{2,5})(?:\.(?:TW|TWO))?\b/g)) {
    const ticker = match[1].toUpperCase()
    if (!NON_ENTITY_TICKERS.has(ticker)) {
      addUnique(result, normalizeEntityKey(`stock:${ticker}`))
    }
  }

  return result
}

/**
 * Classify the caller before generation. This is intentionally a small,
 * deterministic structured classifier: Gemini may use the result as context,
 * but it cannot rewrite the routing decision or canonical entities.
 */
export function classifyCallerIntent(
  content: string,
  options: CallerIntentOptions = {}
): CallerIntentAnalysis {
  const normalized = content.trim()
  const entityKeys = Array.from(
    new Set([...extractConversationEntityKeys(normalized), ...(options.entityKeys || [])])
  )
  const addresseeIds = Array.from(
    new Set([...extractMentionUserIds(normalized), ...(options.addresseeIds || [])])
  )

  if (!normalized) {
    return {
      addresseeIds,
      dialogueAct: 'backchannel',
      intent: 'no_ai_request',
      entityKeys,
      needsExternalFact: false,
      confidence: 1
    }
  }

  const transform = TRANSFORM.test(normalized)
  const live = LIVE_FACT.some(pattern => pattern.test(normalized))
  const isCorrection = !transform && !live && CORRECTION_PATTERN.test(normalized)
  const isMemoryQuestion = !transform && MEMORY_PATTERN.test(normalized)
  const news = NEWS.test(normalized)
  const broadMarketEvent =
    !transform &&
    BROAD_MARKET.test(normalized) &&
    MARKET_EVENT_QUERY.test(normalized) &&
    !hasSpecificStockTarget(normalized, entityKeys)
  const isStockFact = !transform && !news && !broadMarketEvent && hasStockContext(normalized, entityKeys)
  const isStockAnalysis = isStockFact && STOCK_ANALYSIS_PATTERN.test(normalized)
  const botOrSelfChat =
    BOT_OR_SELF_CHAT.test(normalized) &&
    !NEWS.test(normalized) &&
    !SEARCH_REQUEST.test(normalized) &&
    !broadMarketEvent
  const current =
    !transform &&
    !botOrSelfChat &&
    (broadMarketEvent ||
      live ||
      (RECENT.test(normalized) &&
        !SOCIAL.test(normalized) &&
        /誰|什麼|幾度|多少|如何|怎樣|怎麼|哪|有沒有|嗎|地震|颱風|賽事|發生|更新|版本|消息|進展|情況|價格|天氣|新遊戲|上映|結果|動態|[?？]/.test(
          normalized
        )))
  const isQuestion =
    /[?？]/.test(normalized) ||
    /(?:嗎|什麼|怎麼|如何|哪裡|是否|能不能|可不可以|多少|為什麼)/i.test(normalized)
  const isRequest = REQUEST_PATTERN.test(normalized)

  let dialogueAct: DialogueAct = 'statement'
  let intent: CallerIntent = 'casual_chat'
  let confidence = 0.62

  if (isCorrection) {
    dialogueAct = 'correction'
    intent = 'correct_bot'
    confidence = 0.98
  } else if (isMemoryQuestion) {
    dialogueAct = isQuestion || isRequest ? 'question' : 'request_action'
    intent = 'ask_memory'
    confidence = 0.94
  } else if (isStockAnalysis) {
    dialogueAct = isRequest ? 'request_action' : 'question'
    intent = 'ask_analysis'
    confidence = 0.92
  } else if (isStockFact) {
    dialogueAct = isRequest ? 'request_action' : 'question'
    intent = 'ask_stock_fact'
    confidence = 0.93
  } else if (current) {
    dialogueAct = isRequest ? 'request_action' : 'question'
    intent = 'current_events'
    confidence = 0.9
  } else if (isRequest) {
    dialogueAct = 'request_action'
    confidence = 0.84
  } else if (AGREEMENT_PATTERN.test(normalized)) {
    dialogueAct = 'agreement'
    confidence = 0.9
  } else if (BACKCHANNEL_PATTERN.test(normalized)) {
    dialogueAct = 'backchannel'
    confidence = 0.88
  } else if (isQuestion) {
    dialogueAct = 'question'
    confidence = 0.78
  }

  return {
    addresseeIds,
    dialogueAct,
    intent,
    entityKeys,
    needsExternalFact: isStockIntent(intent) || intent === 'current_events',
    confidence
  }
}

/**
 * Gate automatic profile writes.
 * Skips bot corrections, memory query requests, empty prompts, and trivial single-word backchannels.
 * Substantive user discussions, topics, interests, and questions sent to Bobo are forwarded to Mem0.
 */
export function shouldWriteMemoryCandidate(
  content: string,
  analysis = classifyCallerIntent(content)
): boolean {
  if (
    analysis.intent === 'correct_bot' ||
    analysis.intent === 'ask_memory' ||
    analysis.intent === 'no_ai_request'
  ) {
    return false
  }

  const trimmed = content.trim()
  if (!trimmed || trimmed.length <= 2) {
    return false
  }

  // Numeric-only messages are usually counters, test inputs, IDs, or other
  // low-context fragments rather than durable facts about the caller.
  if (/^[\d\s.,+-]+$/.test(trimmed)) {
    return false
  }

  // Skip pure trivial backchannels/agreements (e.g. "好", "笑死", "真的", "哈哈")
  if (AGREEMENT_PATTERN.test(trimmed) || BACKCHANNEL_PATTERN.test(trimmed)) {
    return false
  }

  return true
}

function tokenize(content: string): Set<string> {
  const tokens = new Set<string>()
  const cleaned = content
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<@!?\d+>/g, ' ')
    .trim()

  const runs = cleaned.match(/[A-Za-z0-9_]+|[\u3400-\u9fff]+/g) || []
  for (const run of runs) {
    if (/^[A-Za-z0-9_]+$/.test(run)) {
      const token = run.toLowerCase()
      if (!STOP_WORDS.has(token)) tokens.add(token)
      continue
    }

    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.add(run)
      continue
    }

    // Character bigrams give Chinese messages a small, deterministic semantic
    // signal without pretending that this router is an embedding model.
    for (let index = 0; index < run.length - 1; index++) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }

  return tokens
}

function getEntityKeys(message: ConversationMessage): Set<string> {
  const keys = new Set<string>()
  for (const key of [
    ...(message.entityKeys || []),
    ...extractConversationEntityKeys(message.content)
  ]) {
    if (key.trim()) keys.add(normalizeEntityKey(key))
  }
  return keys
}

function getMentionIds(message: ConversationMessage): Set<string> {
  return new Set([...(message.mentionUserIds || []), ...extractMentionUserIds(message.content)])
}

function intersectionSize(left: Set<string>, right: Set<string>): number {
  let count = 0
  for (const value of left) {
    if (right.has(value)) count++
  }
  return count
}

function lexicalSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  const intersection = intersectionSize(left, right)
  if (intersection === 0) return 0

  const union = new Set([...left, ...right]).size
  const jaccard = intersection / union
  const overlapCoefficient = intersection / Math.min(left.size, right.size)
  return Math.max(jaccard, overlapCoefficient)
}

function temporalProximity(
  current: ConversationMessage,
  candidate: ConversationMessage,
  now: number
): number {
  const ageMs = Math.max(0, now - candidate.timestamp)
  return Math.exp(-ageMs / (30 * 60 * 1000))
}

/** Score one candidate edge using only deterministic metadata and lexical signals. */
export function scoreConversationEdge(
  current: ConversationMessage,
  candidate: ConversationMessage,
  now = current.timestamp
): ConversationEdgeScore {
  const currentEntities = getEntityKeys(current)
  const candidateEntities = getEntityKeys(candidate)
  const currentMentions = getMentionIds(current)
  const candidateMentions = getMentionIds(candidate)
  const semanticSimilarity = lexicalSimilarity(
    tokenize(current.content),
    tokenize(candidate.content)
  )
  const entityOverlap =
    currentEntities.size > 0 &&
    candidateEntities.size > 0 &&
    intersectionSize(currentEntities, candidateEntities) > 0
      ? 1
      : 0
  const conflictingEntity =
    currentEntities.size > 0 && candidateEntities.size > 0 && entityOverlap === 0 ? 1 : 0

  const signals = {
    explicitReply: current.replyToId === candidate.id ? 1 : 0,
    directMention:
      currentMentions.has(candidate.authorId) || candidateMentions.has(current.authorId) ? 1 : 0,
    entityOverlap,
    semanticSimilarity,
    sameSpeakerContinuation: current.authorId === candidate.authorId ? 1 : 0,
    temporalProximity: temporalProximity(current, candidate, now),
    conflictingEntity
  }

  const total =
    WEIGHTS.explicitReply * signals.explicitReply +
    WEIGHTS.directMention * signals.directMention +
    WEIGHTS.entityOverlap * signals.entityOverlap +
    WEIGHTS.semanticSimilarity * signals.semanticSimilarity +
    WEIGHTS.sameSpeakerContinuation * signals.sameSpeakerContinuation +
    WEIGHTS.temporalProximity * signals.temporalProximity +
    WEIGHTS.conflictingEntity * signals.conflictingEntity

  return { messageId: candidate.id, total, ...signals }
}

function rootIdFor(messageId: string, messagesById: Map<string, ConversationMessage>): string {
  let currentId = messageId
  const visited = new Set<string>()

  while (!visited.has(currentId)) {
    visited.add(currentId)
    const current = messagesById.get(currentId)
    if (!current?.replyToId || !messagesById.has(current.replyToId)) return currentId
    currentId = current.replyToId
  }

  return currentId
}

function isImplicitLink(score: ConversationEdgeScore, minScore: number): boolean {
  const hasTopicSignal =
    score.directMention === 1 ||
    score.entityOverlap === 1 ||
    score.semanticSimilarity >= SEMANTIC_SIGNAL_THRESHOLD
  return hasTopicSignal && score.total >= minScore
}

/**
 * Route a new message to one thread. Explicit replies are hard links; implicit
 * links need a topic signal and a score above the threshold. Otherwise a new
 * thread is opened and unrelated candidates are dropped.
 */
export function routeConversation(
  current: ConversationMessage,
  candidates: readonly ConversationMessage[],
  options: ConversationRoutingOptions = {}
): ConversationRoutingResult {
  const uniqueCandidates = Array.from(
    new Map(
      candidates
        .filter(candidate => candidate.id !== current.id)
        .map(candidate => [candidate.id, candidate])
    ).values()
  )
  const now = options.now ?? current.timestamp
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE
  const scores = uniqueCandidates
    .map(candidate => scoreConversationEdge(current, candidate, now))
    .sort((left, right) => right.total - left.total)
  const messagesById = new Map(uniqueCandidates.map(candidate => [candidate.id, candidate]))

  const explicitParent = current.replyToId ? messagesById.get(current.replyToId) : undefined
  const bestImplicitParent = scores.find(score => isImplicitLink(score, minScore))
  const hasExplicitReply = Boolean(current.replyToId)
  const parent =
    explicitParent ||
    (!hasExplicitReply && bestImplicitParent
      ? messagesById.get(bestImplicitParent.messageId)
      : undefined)
  const rootId = parent ? rootIdFor(parent.id, messagesById) : current.replyToId || current.id
  const selectedIds = new Set<string>()

  if (parent) {
    // Preserve the complete known reply chain for the chosen parent.
    for (const candidate of uniqueCandidates) {
      if (rootIdFor(candidate.id, messagesById) === rootId) selectedIds.add(candidate.id)
    }
  }

  for (const score of scores) {
    if (
      score.messageId === explicitParent?.id ||
      (!hasExplicitReply && isImplicitLink(score, minScore))
    ) {
      selectedIds.add(score.messageId)
    }
  }

  const selectedMessages = uniqueCandidates
    .filter(candidate => selectedIds.has(candidate.id))
    .sort((left, right) => left.timestamp - right.timestamp)
  const droppedMessages = uniqueCandidates
    .filter(candidate => !selectedIds.has(candidate.id))
    .sort((left, right) => left.timestamp - right.timestamp)

  return {
    threadId: `thread:${rootId}`,
    parentId: parent?.id || null,
    selectedMessages,
    droppedMessages,
    scores
  }
}

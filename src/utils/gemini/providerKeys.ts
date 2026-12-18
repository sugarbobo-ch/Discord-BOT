import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

export function providerKey(name: 'TAVILY_API_KEY' | 'GROQ_API_KEY'): string | undefined {
  const override = process.env[name]?.trim()
  if (override || process.env.NODE_ENV === 'test') return override
  try {
    return parseEnv(readFileSync('.env', 'utf8'))[name]?.trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

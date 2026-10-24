/** Bounds foreground waiting. SDK requests already in flight may finish later. */
export async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Operation deadline exceeded.')), timeoutMs)
  })
  try {
    return await Promise.race([operation(), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function measureChatStage<T>(
  userId: string,
  stage: string,
  operation: () => Promise<T>
): Promise<T> {
  const startedAt = performance.now()
  let status = 'completed'
  try {
    return await operation()
  } catch (error) {
    status = 'failed'
    throw error
  } finally {
    console.log(
      `[ChatLatency] ${JSON.stringify({
        userId,
        stage,
        status,
        elapsedMs: Math.round(performance.now() - startedAt)
      })}`
    )
  }
}

/** Bound startup work even when AbortSignal.timeout is unavailable. */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms = 15000,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error("Cloud startup timed out"))
    }, ms)
  })
  try {
    return await Promise.race([run(controller.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

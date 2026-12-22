/** Whether the app quits when its main window is closed (main-window::REQ-001) */
export function quitsWithMainWindow(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin'
}

export interface QuitSteps {
  /** What has to be done before the app ends; its synchronous part runs at once */
  cleanUp: () => Promise<void>
  quit: () => void
  /** Ends the app without asking anyone, for a clean-up that does not come to an end */
  forceQuit: () => void
  limitMs: number
}

/**
 * The app's `before-quit` handler. Electron does not wait for an asynchronous one, so the first quit is held back, the
 * clean-up runs, and then the app quits. Any other quit that comes meanwhile, such as the main window being closed, is held
 * back too: let through, it would end the app in the middle of the clean-up.
 */
export function quitAfterCleanUp({ cleanUp, quit, forceQuit, limitMs }: QuitSteps): (e: { preventDefault(): void }) => void {
  let state: 'running' | 'cleaning' | 'done' = 'running'
  return (e) => {
    if (state === 'done') return
    e.preventDefault()
    if (state === 'cleaning') return
    state = 'cleaning'
    const limit = setTimeout(forceQuit, limitMs)
    void cleanUp()
      .catch((err) => console.error('[quit] 清理出错', err))
      .then(() => {
        clearTimeout(limit)
        state = 'done'
        quit()
      })
  }
}

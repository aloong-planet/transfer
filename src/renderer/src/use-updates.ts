// The renderer's side of the app update: the view main sends, and the requests to open Settings at the Updates section.
import { useCallback, useEffect, useState } from 'react'
import type { UpdatesView } from '@shared/ipc'

/** What main says of the app update, null until its first answer, and the switch */
export function useUpdates(): { updates: UpdatesView | null; setAutoCheck: (on: boolean) => void } {
  const [updates, setUpdates] = useState<UpdatesView | null>(null)
  useEffect(() => {
    let live = true
    const unsubscribe = window.transfer.onUpdatesChanged(setUpdates)
    // Subscribed first: an event that arrives before this answer is newer than it
    void window.transfer.getUpdates().then((view) => live && setUpdates((newer) => newer ?? view))
    return () => {
      live = false
      unsubscribe()
    }
  }, [])
  const setAutoCheck = useCallback((on: boolean) => {
    // Shown at once; main's own view follows
    setUpdates((view) => view && { ...view, autoCheck: on })
    void window.transfer.setAutoUpdateCheck(on)
  }, [])
  return { updates, setAutoCheck }
}

/**
 * Calls `open` when Settings is to open at the Updates section: a menu item or a failed install asked for it. Main keeps
 * the request until it is taken, so one made before this window could hear it is found when the window starts.
 */
export function useUpdatesRequest(open: () => void): void {
  useEffect(() => {
    const take = (): void => {
      void window.transfer.takeUpdatesRequest().then((requested) => requested && open())
    }
    take()
    return window.transfer.onOpenUpdates(take)
  }, [open])
}

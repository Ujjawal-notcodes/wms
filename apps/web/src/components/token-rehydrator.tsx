'use client'

/**
 * TokenRehydrator
 *
 * Ensures the api-client's in-memory `accessToken` is populated after Zustand
 * rehydration completes, then validates the session against /auth/me to keep
 * user profile & permissions current.
 */

import { useEffect } from 'react'
import { useAuthStore, type AuthUser } from '@/store/auth.store'
import {
  api,
  setAccessToken,
  getAccessToken,
  ensureFreshToken,
  clearSessionAndRedirect,
} from '@/lib/api-client'

let hydrated = false
let syncingPromise: Promise<void> | null = null

export default function TokenRehydrator() {
  useEffect(() => {
    if (hydrated || syncingPromise) return

    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let unmounted = false

    const waitForPersistHydration = async () => {
      if (useAuthStore.persist.hasHydrated()) return
      await new Promise<void>((resolve) => {
        const unsub = useAuthStore.persist.onFinishHydration(() => {
          unsub()
          resolve()
        })
      })
    }

    const syncSession = async (attempt = 0): Promise<void> => {
      try {
        await waitForPersistHydration()

        const state = useAuthStore.getState()
        let token: string | null = state.accessToken ?? getAccessToken()

        if (token) {
          setAccessToken(token)
        } else {
          token = await ensureFreshToken(false)
        }

        const freshUser = await api.get<AuthUser>('/auth/me')

        // Use the latest in-memory token in case /auth/me triggered a silent 401 refresh
        const latestToken = getAccessToken() ?? token
        useAuthStore.getState().setAuth(freshUser, latestToken)
        hydrated = true
      } catch (err: unknown) {
        const statusCode =
          (err as { statusCode?: number })?.statusCode ?? 0

        if (statusCode === 401 || statusCode === 403) {
          console.warn('[TokenRehydrator] Session invalid — redirecting to login')
          hydrated = true
          useAuthStore.getState().clearAuth()
          clearSessionAndRedirect()
          return
        }

        console.error('[TokenRehydrator] Session sync failed (non-auth error):', err)

        // If we have no user in memory yet (e.g., new tab opened during API restart),
        // retry with bounded backoff so the UI doesn't stay stuck loading forever.
        if (!unmounted && !useAuthStore.getState().user && attempt < 3) {
          const delayMs = 1000 * 2 ** attempt
          retryTimer = setTimeout(() => {
            if (!unmounted && !hydrated) {
              syncingPromise = syncSession(attempt + 1).finally(() => {
                syncingPromise = null
              })
            }
          }, delayMs)
        }
      }
    }

    syncingPromise = syncSession().finally(() => {
      syncingPromise = null
    })

    return () => {
      unmounted = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [])

  return null
}

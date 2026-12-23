/**
 * Zustand auth store.
 * Holds the current user profile and access token in memory.
 * Persisted to sessionStorage so it survives page refreshes within the tab.
 */

import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { registerAuthSync, setAccessToken } from '@/lib/api-client'

export interface AuthUser {
  id: string
  email: string
  fullName: string
  orgId: string
  permissions: string[] // ['skus:read', 'inventory:create', ...]
}

interface AuthState {
  user: AuthUser | null
  accessToken: string | null

  // Actions
  setAuth: (user: AuthUser, accessToken: string) => void
  setToken: (accessToken: string) => void
  clearAuth: () => void
  hasPermission: (module: string, action: string) => boolean
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      accessToken: null,

      setAuth: (user, accessToken) => {
        setAccessToken(accessToken)
        set({ user, accessToken })
      },

      setToken: (accessToken) => {
        setAccessToken(accessToken)
        set({ accessToken })
      },

      clearAuth: () => {
        setAccessToken(null)
        set({ user: null, accessToken: null })
      },

      hasPermission: (module, action) => {
        const perms = get().user?.permissions ?? []
        return perms.includes(`${module}:${action}`)
      },
    }),
    {
      name: 'wms-auth',
      storage: createJSONStorage(() =>
        typeof window !== 'undefined' ? sessionStorage : ({} as Storage),
      ),
      partialize: (state) => ({
        user: state.user,
        accessToken: state.accessToken,
      }),
      onRehydrateStorage: () => (state) => {
        if (state?.accessToken) {
          setAccessToken(state.accessToken)
        }
      },
    },
  ),
)

if (typeof window !== 'undefined') {
  registerAuthSync({
    onTokenRefreshed: (token) => {
      useAuthStore.getState().setToken(token)
    },
    onSessionCleared: () => {
      useAuthStore.getState().clearAuth()
    },
  })
}

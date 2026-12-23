import type { FastifyRequest, FastifyReply } from 'fastify'
import { db, users, refreshTokens, userRoles, rolePermissions, permissions } from '@wms/db'
import { eq, and, gt, gte, isNull, inArray } from 'drizzle-orm'
import { loginSchema, changePasswordSchema } from '@wms/shared'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import { env } from '../../config/env.js'
import { invalidatePermissionCache } from '../../middleware/require-permission.js'

const ROTATION_GRACE_WINDOW_MS = 10_000

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function isSecureCookie(request: FastifyRequest): boolean {
  return env.COOKIE_SECURE ?? request.protocol === 'https'
}

function parseDurationSeconds(spec: string, fallbackSeconds: number): number {
  const match = /^(\d+)\s*([smhd])?$/i.exec(spec.trim())
  if (!match) return fallbackSeconds
  const value = Number(match[1])
  const unit = (match[2] ?? 's').toLowerCase()
  const multipliers: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 }
  return value * (multipliers[unit] ?? 1)
}

function getAuthCookieOptions(request: FastifyRequest, maxAge: number) {
  return {
    httpOnly: true,
    secure: isSecureCookie(request),
    sameSite: 'lax' as const,
    path: '/', // '/' so the browser sends cookies across Next.js + API paths on the same site
    maxAge,
  }
}

export async function login(request: FastifyRequest, reply: FastifyReply) {
  const parsed = loginSchema.safeParse(request.body)
  if (!parsed.success) {
    return reply.status(400).send({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Invalid input parameters',
      details: parsed.error.flatten().fieldErrors,
    })
  }

  const { email, password } = parsed.data

  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.email, email), eq(users.isActive, true)))

  if (!user) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid email or password',
    })
  }

  const isMatch = await bcrypt.compare(password, user.passwordHash)
  if (!isMatch) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid email or password',
    })
  }

  await db
    .update(users)
    .set({ lastLoginAt: new Date() })
    .where(eq(users.id, user.id))

  const accessToken = await reply.jwtSign({
    sub: user.id,
    email: user.email,
    orgId: user.orgId,
  })

  const rawRefreshToken = crypto.randomBytes(40).toString('hex')
  const tokenHash = hashToken(rawRefreshToken)

  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 7)

  await db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash,
    expiresAt,
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
  })
  reply.setCookie(
    'refresh_token',
    rawRefreshToken,
    getAuthCookieOptions(request, parseDurationSeconds(env.JWT_REFRESH_EXPIRES_IN, 7 * 24 * 60 * 60)),
  )

  reply.setCookie(
    'access_token',
    accessToken,
    getAuthCookieOptions(request, parseDurationSeconds(env.JWT_ACCESS_EXPIRES_IN, 15 * 60)),
  )

  return { accessToken }
}

export async function refresh(request: FastifyRequest, reply: FastifyReply) {
  const rawToken = request.cookies.refresh_token
  if (!rawToken) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Refresh token required',
    })
  }

  const tokenHash = hashToken(rawToken)
  const now = new Date()

  const [tokenRecord] = await db
    .select()
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.tokenHash, tokenHash),
        gt(refreshTokens.expiresAt, now),
      ),
    )

  if (!tokenRecord) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid or expired refresh token',
    })
  }

  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, tokenRecord.userId), eq(users.isActive, true)))

  if (!user) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'User is inactive or deleted',
    })
  }

  const refreshMaxAgeSeconds = parseDurationSeconds(env.JWT_REFRESH_EXPIRES_IN, 7 * 24 * 60 * 60)

  const rotationResult = await db.transaction(async (tx) => {
    let revokedAt = tokenRecord.revokedAt

    if (!revokedAt) {
      const [claimed] = await tx
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.id, tokenRecord.id), isNull(refreshTokens.revokedAt)))
        .returning({ id: refreshTokens.id })

      if (claimed) {
        const newRawRefreshToken = crypto.randomBytes(40).toString('hex')
        const newTokenHash = hashToken(newRawRefreshToken)
        const expiresAt = new Date(now.getTime() + refreshMaxAgeSeconds * 1000)

        await tx.insert(refreshTokens).values({
          userId: user.id,
          tokenHash: newTokenHash,
          expiresAt,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        })

        return { rotated: true as const, rawRefreshToken: newRawRefreshToken }
      }

      // Another concurrent request claimed the token in the same instant; re-read its revokedAt
      const [latestRecord] = await tx
        .select({ revokedAt: refreshTokens.revokedAt })
        .from(refreshTokens)
        .where(eq(refreshTokens.id, tokenRecord.id))
      revokedAt = latestRecord?.revokedAt ?? null
    }

    // Concurrent-tab grace window: allow a recently rotated token ONLY if an unrevoked
    // successor token exists around that rotation timestamp (prevents logout-token replay).
    if (revokedAt && now.getTime() - revokedAt.getTime() <= ROTATION_GRACE_WINDOW_MS) {
      const successorFloor = new Date(revokedAt.getTime() - 2000)
      const [activeSuccessor] = await tx
        .select({ id: refreshTokens.id })
        .from(refreshTokens)
        .where(
          and(
            eq(refreshTokens.userId, user.id),
            isNull(refreshTokens.revokedAt),
            gt(refreshTokens.expiresAt, now),
            gte(refreshTokens.createdAt, successorFloor),
          ),
        )
        .limit(1)

      if (activeSuccessor) {
        return { rotated: false as const }
      }
    }

    return null
  })

  if (!rotationResult) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid or expired refresh token',
    })
  }

  if (rotationResult.rotated) {
    reply.setCookie(
      'refresh_token',
      rotationResult.rawRefreshToken,
      getAuthCookieOptions(request, refreshMaxAgeSeconds),
    )
  }

  const accessToken = await reply.jwtSign({
    sub: user.id,
    email: user.email,
    orgId: user.orgId,
  })

  reply.setCookie(
    'access_token',
    accessToken,
    getAuthCookieOptions(request, parseDurationSeconds(env.JWT_ACCESS_EXPIRES_IN, 15 * 60)),
  )

  return { accessToken }
}

export async function logout(request: FastifyRequest, reply: FastifyReply) {
  const rawToken = request.cookies.refresh_token

  if (rawToken) {
    const tokenHash = hashToken(rawToken)
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokens.tokenHash, tokenHash))
  }

  const clearOpts = {
    path: '/',
    secure: isSecureCookie(request),
    sameSite: 'lax' as const,
  }

  reply.clearCookie('refresh_token', clearOpts)
  reply.clearCookie('access_token', clearOpts)

  return reply.status(204).send()
}

export async function getMe(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.sub
  if (!userId) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Access token required',
    })
  }

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      orgId: users.orgId,
    })
    .from(users)
    .where(eq(users.id, userId))

  if (!user) {
    return reply.status(404).send({
      statusCode: 404,
      error: 'Not Found',
      message: 'User not found',
    })
  }

  const userRoleRows = await db
    .select({ roleId: userRoles.roleId })
    .from(userRoles)
    .where(eq(userRoles.userId, user.id))

  if (userRoleRows.length === 0) {
    return {
      ...user,
      permissions: [],
    }
  }

  const roleIds = userRoleRows.map((r) => r.roleId)

  const permRows = await db
    .select({
      module: permissions.module,
      action: permissions.action,
    })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(inArray(rolePermissions.roleId, roleIds))

  const permissionStrings = Array.from(
    new Set(permRows.map((p) => `${p.module}:${p.action}`))
  )

  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    orgId: user.orgId,
    permissions: permissionStrings,
  }
}

export async function changePassword(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.sub
  if (!userId) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Access token required',
    })
  }

  const parsed = changePasswordSchema.safeParse(request.body)
  if (!parsed.success) {
    return reply.status(400).send({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Invalid input parameters',
      details: parsed.error.flatten().fieldErrors,
    })
  }

  const { currentPassword, newPassword } = parsed.data

  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))

  if (!user) {
    return reply.status(404).send({
      statusCode: 404,
      error: 'Not Found',
      message: 'User not found',
    })
  }

  const isMatch = await bcrypt.compare(currentPassword, user.passwordHash)
  if (!isMatch) {
    return reply.status(400).send({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Incorrect current password',
    })
  }

  const newPasswordHash = await bcrypt.hash(newPassword, 10)

  await db
    .update(users)
    .set({ passwordHash: newPasswordHash, updatedAt: new Date() })
    .where(eq(users.id, userId))

  invalidatePermissionCache(userId)

  return reply.status(204).send()
}

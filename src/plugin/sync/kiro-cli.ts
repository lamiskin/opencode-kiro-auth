import Database from 'libsql'
import { existsSync } from 'node:fs'
import { extractRegionFromArn, KIRO_CONSTANTS, normalizeRegion } from '../../constants'
import { createDeterministicAccountId } from '../accounts'
import * as logger from '../logger'
import { kiroDb } from '../storage/sqlite'
import { fetchUsageLimits } from '../usage'
import {
  findClientCredsRecursive,
  getCliDbPath,
  makePlaceholderEmail,
  normalizeExpiresAt,
  safeJsonParse
} from './kiro-cli-parser'
import { readActiveProfileArnFromKiroCli } from './kiro-cli-profile'
import {
  getStaleKiroCliAccountIds,
  STALE_CLI_ACCOUNT_REASON,
  type SyncedCliAccount
} from './stale-accounts'

export async function syncFromKiroCli() {
  const dbPath = getCliDbPath()
  if (!existsSync(dbPath)) return
  try {
    const cliDb = new Database(dbPath, { readonly: true })
    cliDb.pragma('busy_timeout = 5000')
    const allRows = cliDb.prepare('SELECT key, value FROM auth_kv').all() as any[]
    // kiro-cli migrates Amazon Q CLI credentials to `kirocli:` keys but can leave the
    // `codewhisperer:` originals behind. Those carry an expired client registration
    // and a token whose expiry is in a date format we can't parse, so importing them
    // pairs a dead client with a dead token. Ignore them whenever current keys exist.
    const hasCurrentKeys = allRows.some(
      (r) => typeof r?.key === 'string' && r.key.startsWith('kirocli:')
    )
    const rows = hasCurrentKeys
      ? allRows.filter((r) => !String(r?.key).startsWith('codewhisperer:'))
      : allRows
    logger.log('Kiro CLI sync: auth_kv keys', {
      imported: rows.map((r) => r.key),
      ignored: allRows.filter((r) => !rows.includes(r)).map((r) => r.key)
    })
    let activeProfileArn: string | undefined
    try {
      const stateRow = cliDb
        .prepare('SELECT value FROM state WHERE key = ?')
        .get('api.codewhisperer.profile') as any
      const parsed = safeJsonParse(stateRow?.value)
      const arn = parsed?.arn || parsed?.profileArn || parsed?.profile_arn
      if (typeof arn === 'string' && arn.trim()) activeProfileArn = arn.trim()
    } catch {
      // Ignore state read failures; token import can proceed.
    }

    // Prefer the current key; an unmigrated legacy `codewhisperer:odic:device-registration`
    // row pairs the new refresh token with a client secret that no longer matches it.
    const deviceRegRow =
      rows.find((r) => r?.key === 'kirocli:odic:device-registration') ||
      rows.find((r) => typeof r?.key === 'string' && r.key.includes('device-registration'))
    const deviceReg = safeJsonParse(deviceRegRow?.value)
    const regCreds = deviceReg ? findClientCredsRecursive(deviceReg) : {}
    const syncedAccounts: SyncedCliAccount[] = []
    // Stale-marking only runs when this pass imported a login; skipped-current rows still count as present.
    let importedAny = false

    for (const row of rows) {
      if (row.key.includes(':token')) {
        const data = safeJsonParse(row.value)
        if (!data) continue

        const isIdc = row.key.includes('odic')
        const authMethod = isIdc ? 'idc' : 'desktop'
        let profileArn: string | undefined = data.profile_arn || data.profileArn
        if (!profileArn && isIdc) profileArn = activeProfileArn || readActiveProfileArnFromKiroCli()
        // kiro-cli stores data.region as the SSO OIDC region it registered the client
        // in and refreshes against; the profileArn region is where the Q API lives.
        // Refreshing against the profile region fails with invalid_grant whenever the
        // two differ, so keep them separate.
        const oidcRegion = normalizeRegion(data.region)
        const clientId = data.client_id || data.clientId || (isIdc ? regCreds.clientId : undefined)
        const clientSecret =
          data.client_secret || data.clientSecret || (isIdc ? regCreds.clientSecret : undefined)
        const all = kiroDb.getAccounts()
        // Without a profile ARN, data.region is the SSO OIDC region, which may have no Q API
        // endpoint for this account. Reuse a stored IdC row's region, else the default.
        const storedRegion =
          isIdc && clientId
            ? all.find((a) => a.auth_method === 'idc' && a.client_id === clientId)?.region
            : undefined
        const idcFallbackRegion =
          storedRegion && storedRegion !== oidcRegion
            ? normalizeRegion(storedRegion)
            : KIRO_CONSTANTS.DEFAULT_REGION
        const serviceRegion =
          extractRegionFromArn(profileArn) || (isIdc ? idcFallbackRegion : oidcRegion)
        const startUrl: string | undefined =
          typeof data.start_url === 'string'
            ? data.start_url
            : typeof data.startUrl === 'string'
              ? data.startUrl
              : undefined

        const accessToken = data.access_token || data.accessToken || ''
        const refreshToken = data.refresh_token || data.refreshToken
        if (!refreshToken) continue

        if (authMethod === 'idc' && (!clientId || !clientSecret)) {
          logger.warn('Kiro CLI sync: missing IDC device credentials; skipping token import')
          continue
        }

        // An expiry we can't parse means "refresh before use", not "valid for another
        // hour": trusting an undated token sends dead bearers and hides the real failure.
        const cliExpiresAt = normalizeExpiresAt(data.expires_at ?? data.expiresAt)

        let usedCount = 0
        let limitCount = 0
        let email: string | undefined
        let usageOk = false

        try {
          const authForUsage: any = {
            refresh: '',
            access: accessToken,
            expires: cliExpiresAt,
            authMethod,
            region: serviceRegion,
            profileArn,
            clientId,
            clientSecret,
            email: ''
          }
          const u = await fetchUsageLimits(authForUsage)
          usedCount = u.usedCount || 0
          limitCount = u.limitCount || 0
          if (typeof u.email === 'string' && u.email) {
            email = u.email
            usageOk = true
          }
        } catch (e) {
          logger.warn('Kiro CLI sync: failed to fetch usage/email; falling back', {
            authMethod,
            serviceRegion,
            oidcRegion
          })
          logger.debug('Kiro CLI sync: usage fetch error', e)
        }

        if (!email) {
          let existing: any | undefined
          if (profileArn) {
            existing = all.find((a) => a.auth_method === authMethod && a.profile_arn === profileArn)
          }
          if (!existing && authMethod === 'idc' && clientId) {
            existing = all.find((a) => a.auth_method === 'idc' && a.client_id === clientId)
          }
          if (existing && typeof existing.email === 'string' && existing.email) {
            email = existing.email
          } else {
            email = makePlaceholderEmail(authMethod, serviceRegion, clientId, profileArn)
          }
        }

        // Reuse known email for this profileArn to avoid duplicate placeholder rows
        let resolvedEmail: string =
          email || makePlaceholderEmail(authMethod, serviceRegion, clientId, profileArn)
        if (resolvedEmail.startsWith('placeholder-')) {
          let existingReal: any | undefined
          if (profileArn) {
            existingReal = all.find(
              (a) =>
                a.auth_method === authMethod &&
                a.profile_arn === profileArn &&
                a.email &&
                !a.email.startsWith('placeholder-')
            )
          }
          if (!existingReal && authMethod === 'idc' && clientId) {
            existingReal = all.find(
              (a) =>
                a.auth_method === 'idc' &&
                a.client_id === clientId &&
                a.email &&
                !a.email.startsWith('placeholder-')
            )
          }
          if (existingReal) {
            resolvedEmail = existingReal.email
          }
        }

        const id = createDeterministicAccountId(resolvedEmail, authMethod, clientId, profileArn)
        const existingById = all.find((a) => a.id === id)
        // A stored row only counts as current if it carries the same client
        // registration kiro-cli holds now; an older one (e.g. imported from the legacy
        // Q CLI rows) refreshes with "invalid_client: Client is expired" forever.
        const sameRegistration =
          !!existingById &&
          (existingById.client_id || null) === (clientId || null) &&
          (existingById.client_secret || null) === (clientSecret || null)
        if (
          existingById &&
          existingById.is_healthy === 1 &&
          existingById.expires_at >= cliExpiresAt &&
          existingById.expires_at > Date.now() &&
          existingById.oidc_region === oidcRegion &&
          sameRegistration
        ) {
          logger.debug('Kiro CLI sync: stored account is current; skipping', { id })
          syncedAccounts.push({ id, email: resolvedEmail, authMethod, clientId, profileArn })
          continue
        }

        if (usageOk) {
          const placeholderEmail = makePlaceholderEmail(
            authMethod,
            serviceRegion,
            clientId,
            profileArn
          )
          const placeholderId = createDeterministicAccountId(
            placeholderEmail,
            authMethod,
            clientId,
            profileArn
          )
          if (placeholderId !== id) {
            const placeholderRow = all.find((a) => a.id === placeholderId)
            if (placeholderRow) {
              await kiroDb.upsertAccount({
                id: placeholderId,
                email: placeholderRow.email,
                authMethod,
                region: placeholderRow.region || serviceRegion,
                oidcRegion: placeholderRow.oidc_region || oidcRegion,
                clientId,
                clientSecret,
                profileArn,
                refreshToken: placeholderRow.refresh_token || refreshToken,
                accessToken: placeholderRow.access_token || accessToken,
                expiresAt: placeholderRow.expires_at || cliExpiresAt,
                rateLimitResetTime: 0,
                isHealthy: false,
                failCount: 10,
                unhealthyReason: 'Replaced by real email',
                recoveryTime: Date.now() + 31536000000,
                usedCount: placeholderRow.used_count || 0,
                limitCount: placeholderRow.limit_count || 0,
                lastSync: Date.now()
              })
            }
          }
        }

        await kiroDb.upsertAccount({
          id,
          email: resolvedEmail,
          authMethod,
          region: serviceRegion,
          oidcRegion,
          clientId,
          clientSecret,
          profileArn,
          startUrl,
          refreshToken,
          accessToken,
          expiresAt: cliExpiresAt,
          rateLimitResetTime: 0,
          isHealthy: true,
          failCount: 0,
          usedCount,
          limitCount,
          lastSync: Date.now()
        })

        syncedAccounts.push({
          id,
          email: resolvedEmail,
          authMethod,
          clientId,
          profileArn
        })
        importedAny = true

        if (authMethod === 'idc' && profileArn) {
          await kiroDb.deleteStaleIdcDuplicates(id, resolvedEmail, profileArn)
        }
      }
    }

    const staleIds = importedAny
      ? getStaleKiroCliAccountIds(kiroDb.getAccounts(), syncedAccounts)
      : []
    if (staleIds.length > 0) {
      await kiroDb.markAccountsUnhealthy(staleIds, STALE_CLI_ACCOUNT_REASON)
      logger.warn('Kiro CLI sync: deactivated stale cached accounts', { count: staleIds.length })
    }

    cliDb.close()
  } catch (e) {
    logger.error('Sync failed', e)
  }
}

export async function writeToKiroCli(acc: any) {
  const dbPath = getCliDbPath()
  if (!existsSync(dbPath)) return
  try {
    const cliDb = new Database(dbPath)
    cliDb.pragma('busy_timeout = 5000')
    const rows = cliDb.prepare('SELECT key, value FROM auth_kv').all() as any[]
    const targetKey = acc.authMethod === 'idc' ? 'kirocli:odic:token' : 'kirocli:social:token'
    const row = rows.find((r) => r.key === targetKey || r.key.endsWith(targetKey))
    if (row) {
      const data = JSON.parse(row.value)
      data.access_token = acc.accessToken
      data.refresh_token = acc.refreshToken
      data.expires_at = new Date(acc.expiresAt).toISOString()
      cliDb.prepare('UPDATE auth_kv SET value = ? WHERE key = ?').run(JSON.stringify(data), row.key)
    }
    cliDb.close()
  } catch (e) {
    logger.warn('Write back failed', e)
  }
}

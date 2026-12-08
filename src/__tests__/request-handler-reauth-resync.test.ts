import { CodeWhispererStreamingClient } from '@aws/codewhisperer-streaming-client'
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { clearSdkClientCache } from '../plugin/sdk-client.js'
import type { ManagedAccount } from '../plugin/types.js'

mock.module('../plugin/logger.js', () => ({
  debug: () => {},
  error: () => {},
  warn: () => {},
  log: () => {},
  getTimestamp: () => '2026-12-08T00:00:00.000Z',
  logApiError: () => {},
  logApiRequest: () => {},
  logApiResponse: () => {},
  logApiUsage: () => {},
  estimateTokens: () => 100,
  redactRequestContent: (data: any) => data,
  initializeLogs: () => {},
  logShape: () => {},
  computeHistoryShape: () => [],
  computeHistoryHashes: () => []
}))
mock.module('../plugin/storage/sqlite.js', () => ({
  kiroDb: {
    getAccounts: () => [],
    upsertAccount: async () => {},
    deleteAccount: async () => {},
    batchUpsertAccounts: async () => {}
  }
}))

let syncFromKiroCliCalls = 0
mock.module('../plugin/sync/kiro-cli.js', () => ({
  syncFromKiroCli: async () => {
    syncFromKiroCliCalls++
  },
  writeToKiroCli: async () => {}
}))

const { AccountManager } = await import('../plugin/accounts.js')
const { RequestHandler } = await import('../core/request/request-handler.js')

const sendSpy = spyOn(CodeWhispererStreamingClient.prototype, 'send').mockImplementation(
  async () => ({})
)

afterAll(() => {
  clearSdkClientCache()
  sendSpy.mockRestore()
})

function makeAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-1',
    email: 'user@corp.example',
    authMethod: 'idc',
    region: 'us-east-1',
    clientId: 'cid',
    clientSecret: 'csec',
    refreshToken: 'refresh',
    accessToken: 'access',
    expiresAt: Date.now() + 3600000,
    isHealthy: false,
    unhealthyReason: 'invalid_grant',
    failCount: 10,
    ...overrides
  } as ManagedAccount
}

function harness(findAllResult: () => ManagedAccount[], reauthorize: () => Promise<void>) {
  clearSdkClientCache()
  const unhealthyAccount = makeAccount()
  const accountManager = new AccountManager([unhealthyAccount], 'sticky')
  const repository: any = {
    invalidateCache: () => {},
    findAll: async () => findAllResult(),
    save: async () => {},
    batchSave: async () => {}
  }
  const config: any = {
    max_request_iterations: 5,
    request_timeout_ms: 5_000,
    rate_limit_max_retries: 2,
    rate_limit_retry_delay_ms: 1,
    token_expiry_buffer_ms: 0,
    auto_sync_kiro_cli: true,
    account_selection_strategy: 'sticky',
    enable_log_api_request: false
  }

  let reauthorizeCalls = 0
  const handler: any = new RequestHandler(accountManager, config, repository, {
    notify: () => {},
    reauthorize: async () => {
      reauthorizeCalls++
      await reauthorize()
    }
  })

  handler.accountSelector = {
    selectHealthyAccount: async () => {
      const [acc] = accountManager.getAccounts()
      return acc
    }
  }
  handler.tokenRefresher = {
    refreshIfNeeded: async (selected: any) => ({ account: selected, shouldContinue: false }),
    forceRefresh: async () => {}
  }
  handler.prepareSdkRequest = () => ({
    region: 'us-east-1',
    effort: undefined,
    conversationState: {},
    profileArn: undefined,
    conversationId: 'conversation-1',
    streaming: false,
    effectiveModel: 'claude-sonnet-4-5'
  })
  handler.responseHandler = { handleSdkSuccess: async () => new Response('ok') }
  handler.usageTracker = { syncUsage: () => {} }

  return { handler, accountManager, getReauthorizeCalls: () => reauthorizeCalls }
}

function request(handler: any) {
  return handler.handle('https://q.us-east-1.amazonaws.com/models/claude-sonnet-4-5', {
    body: '{}'
  })
}

describe('RequestHandler re-auth resync recovery', () => {
  beforeEach(() => {
    syncFromKiroCliCalls = 0
  })

  test('recovers from a Kiro CLI resync without calling the host reauthorize stub', async () => {
    const recoveredAccount = makeAccount({
      isHealthy: true,
      unhealthyReason: undefined,
      failCount: 0
    })
    const { handler, accountManager, getReauthorizeCalls } = harness(
      () => [recoveredAccount],
      async () => {
        throw new Error('Re-authorization not yet implemented in v2 adapter.')
      }
    )

    const response = await request(handler)

    expect(response.status).toBe(200)
    expect(getReauthorizeCalls()).toBe(0)
    expect(syncFromKiroCliCalls).toBeGreaterThan(0)
    expect(accountManager.getAccounts()[0].isHealthy).toBe(true)
  })

  test('falls through to the host reauthorize when resync alone finds nothing usable, and surfaces its failure', async () => {
    const stillUnhealthy = makeAccount()
    const { handler, getReauthorizeCalls } = harness(
      () => [stillUnhealthy],
      async () => {
        throw new Error('Re-authorization not yet implemented in v2 adapter.')
      }
    )

    await expect(request(handler)).rejects.toThrow(
      'All accounts are permanently unhealthy. Please re-authenticate.'
    )

    expect(getReauthorizeCalls()).toBe(1)
  })
})

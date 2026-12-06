// import {
//   type BinanceProbeObservation,
//   parseProbeObservation,
// } from '@/lib/binance-square-probe'
// import {
//   indexBinanceSquareTasks,
//   reservedBinanceProbeTargets,
// } from '@/lib/binance-square-tasks'
import { sha256Hex } from '@/lib/canonical-json'
import { dbg } from '@/lib/capture-debug'
import { getOrCreateDeviceIdentity } from '@/lib/device-key'
import {
  type CapturedAction,
  mapCaptureToCampaigns,
  mergeAction,
} from '@/lib/engagement-capture'
import { VERIFY_RETRY_DELAY_MS, WEB_ENDPOINT } from '@/lib/env'
import { GqlError, gql } from '@/lib/gql'
import { broadcastToContent, onMessage } from '@/lib/messaging'
import {
  buildProofCanonical,
  hmacSignProof,
  randomProofNonce,
} from '@/lib/proof'
import {
  type AvailableEngagementsResult,
  type AvailableTweet,
  type AvailableTweetsResult,
  CREATE_AUTO_REINVEST_MUTATION,
  CREATE_EXTENSION_PAIRING_MUTATION,
  type CreateAutoReinvestResult,
  type CreateAutoReinvestVars,
  type CreateExtensionPairingResult,
  type CreateExtensionPairingVars,
  CURRENT_ENGAGEMENT_MARKET_PRICES_QUERY,
  type CurrentEngagementMarketPricesResult,
  type CurrentEngagementMarketPricesVars,
  LIGHTHOUSE_MEMBERS_QUERY,
  type LighthouseMember,
  type LighthouseMembersResult,
  MANUAL_AVAILABLE_ENGAGEMENTS_QUERY,
  MANUAL_AVAILABLE_TWEETS_QUERY,
  MANUAL_MY_RESERVED_ENGAGEMENTS_QUERY,
  ME_QUERY,
  type MeResult,
  MINT_ENGAGEMENT_TICKET_MUTATION,
  type MintEngagementTicketResult,
  MY_X_ANALYTICS_QUERY,
  type MyReservedEngagementsResult,
  POLL_EXTENSION_PAIRING_QUERY,
  type PollExtensionPairingResult,
  PREVIEW_PROMOTE_TWEET_PRICING_QUERY,
  PROMOTE_TWEET_MUTATION,
  type PreviewPromoteTweetPricingResult,
  type PreviewPromoteTweetPricingVars,
  type PromoteTweetPricingQuote,
  type PromoteTweetResult,
  type PromoteTweetVars,
  RECORD_TWEET_DWELL_MUTATION,
  REPORT_ENGAGEMENT_CAPTURE_MUTATION,
  RESERVE_SLOT_MUTATION,
  RESERVE_TIMELINE_SLOT_MUTATION,
  type ReportEngagementCaptureResult,
  type ReserveSlotResult,
  type ReserveTimelineSlotResult,
  SAVE_X_ANALYTICS_MUTATION,
  type SaveXAnalyticsResult,
  type SaveXAnalyticsVars,
  SUBMIT_ENGAGEMENT_PROOF_MUTATION,
  type SubmitEngagementProofResult,
  VERIFY_ENGAGEMENT_MUTATION,
  type VerifyEngagementResult,
  type XAnalyticsStatusResult,
} from '@/lib/queries'
import {
  childSpendActionKey,
  releaseSpendActionKey,
  releaseSpendActionKeyAfterDefiniteFailure,
  spendActionKey,
} from '@/lib/spend-idempotency'
import {
  type ActiveCampaignSummary,
  type CampaignTaskCache,
  type LighthouseSelectedStatus,
  localStore,
  type RawCapturedAction,
  sessionStore,
  type TweetCampaignSummary,
} from '@/lib/storage'
import { tierDisplay } from '@/lib/tier-display'
import { extractTweetIdFromUrl } from '@/lib/twitter-dom'
import {
  analyticsWindowAction,
  claimAnalyticsCapture,
  closeAnalyticsCaptureTab,
  closeAnalyticsCaptureWindow,
  finishAnalyticsCapture,
  pendingAnalyticsCapture,
  reportAnalyticsCapture,
  retainAnalyticsSave,
  startAnalyticsCapture,
  inlineAnalyticsStatus,
  expireInlineAnalytics,
} from '@/lib/x-analytics-auto-capture'
import type {
  // MsgRequest, // Binance Square handler disabled
  MsgResponse,
  PairingState,
  PromoteAction,
  SubmitErrorCode,
} from '@/types/messages'
import { API_ENDPOINT as connectionEndpoint } from '../lib/env'
import {
  isLighthouse3Endpoint,
  pairingPage,
  resumeLighthouse3Proof,
} from '../lib/lighthouse3-transport'

const ALARM_NAME = 'lhdao-sync'
const RAW_CAPTURE_TTL_MS = 10 * 60 * 1000
const MAX_RAW_CAPTURES = 80
// const MAX_BINANCE_PROBE_OBSERVATIONS = 100
// const BINANCE_PROBE_TTL_MS = 24 * 60 * 60 * 1_000
// // Page and service-worker clocks may differ briefly, but future fixtures must
// // not remain live forever or crowd real observations out of the bounded store.
// const BINANCE_PROBE_CLOCK_SKEW_MS = 5 * 60 * 1_000
const SUPPORTED_ACTIONS = new Set<CampaignTaskCache['actionType']>([
  'LIKE',
  'RT',
  'COMMENT',
  'COMMENT_LIKE',
  'FOLLOW',
])

function isSupportedXAction(
  action: AvailableEngagementsResult['availableEngagements'][number]['actions'][number],
): action is AvailableEngagementsResult['availableEngagements'][number]['actions'][number] & {
  actionType: CampaignTaskCache['actionType']
} {
  return SUPPORTED_ACTIONS.has(
    action.actionType as CampaignTaskCache['actionType'],
  )
}

// type BinanceProbeRuntimeOptions = {
//   now?: number
//   enabled?: boolean
// }
//
// let binanceProbeStorageQueue: Promise<void> = Promise.resolve()
//
// function withBinanceProbeStorage<T>(operation: () => Promise<T>): Promise<T> {
//   const result = binanceProbeStorageQueue.then(operation)
//   binanceProbeStorageQueue = result.then(
//     () => undefined,
//     () => undefined,
//   )
//   return result
// }
//
// function binanceProbeKey(observation: BinanceProbeObservation): string {
//   return JSON.stringify([
//     observation.method,
//     observation.path,
//     observation.status,
//     observation.target,
//     observation.requestShape,
//     observation.responseShape,
//   ])
// }
//
// function isLiveBinanceProbeTimestamp(
//   observation: BinanceProbeObservation,
//   now: number,
// ): boolean {
//   const capturedAt = Date.parse(observation.capturedAt)
//   return (
//     capturedAt >= now - BINANCE_PROBE_TTL_MS &&
//     capturedAt <= now + BINANCE_PROBE_CLOCK_SKEW_MS
//   )
// }
//
// async function liveBinanceProbeObservationsUnlocked(
//   now: number,
// ): Promise<BinanceProbeObservation[]> {
//   const raw = await sessionStore.get('binanceSquareProbeObservations')
//   const stored = Array.isArray(raw) ? raw : []
//   const parsed = stored.map(parseProbeObservation)
//   const live = parsed
//     .filter((item): item is BinanceProbeObservation => item !== null)
//     .filter((item) => isLiveBinanceProbeTimestamp(item, now))
//     .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt))
//     .slice(-MAX_BINANCE_PROBE_OBSERVATIONS)
//   if (
//     !Array.isArray(raw) ||
//     live.length !== stored.length ||
//     live.some((item, index) => {
//       const original = parsed[index]
//       return !original || JSON.stringify(item) !== JSON.stringify(original)
//     })
//   ) {
//     await sessionStore.set('binanceSquareProbeObservations', live)
//   }
//   return live
// }
//
// export async function liveBinanceProbeObservations({
//   now = Date.now(),
//   enabled = CAPTURE_DEBUG,
// }: BinanceProbeRuntimeOptions = {}): Promise<BinanceProbeObservation[]> {
//   if (!enabled) return []
//   return withBinanceProbeStorage(() =>
//     liveBinanceProbeObservationsUnlocked(now),
//   )
// }
//
// export async function appendBinanceProbeObservation(
//   value: unknown,
//   options: BinanceProbeRuntimeOptions = {},
// ): Promise<void> {
//   const { now = Date.now(), enabled = CAPTURE_DEBUG } = options
//   if (!enabled) return
//   const observation = parseProbeObservation(value)
//   if (!observation || !isLiveBinanceProbeTimestamp(observation, now)) return
//   await withBinanceProbeStorage(async () => {
//     const index = (await sessionStore.get('binanceSquareTasks')) ?? {
//       byContentId: {},
//       byAuthorId: {},
//     }
//     const allowed = reservedBinanceProbeTargets(index)
//     if (
//       !allowed.some(
//         (target) =>
//           target.kind === observation.target.kind &&
//           target.id === observation.target.id,
//       )
//     ) {
//       return
//     }
//     const existing = await liveBinanceProbeObservationsUnlocked(now)
//     const key = binanceProbeKey(observation)
//     const duplicate = existing.find((item) => binanceProbeKey(item) === key)
//     if (
//       duplicate &&
//       Date.parse(duplicate.capturedAt) >= Date.parse(observation.capturedAt)
//     ) {
//       return
//     }
//     const next = existing
//       .filter((item) => binanceProbeKey(item) !== key)
//       .concat(observation)
//       .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt))
//       .slice(-MAX_BINANCE_PROBE_OBSERVATIONS)
//     await sessionStore.set('binanceSquareProbeObservations', next)
//   })
// }
//
// export async function handleBinanceProbeRequest(
//   req: MsgRequest,
//   options: BinanceProbeRuntimeOptions = {},
// ): Promise<MsgResponse | null> {
//   const enabled = options.enabled ?? CAPTURE_DEBUG
//   if (!enabled) {
//     if (req.type === 'get-binance-probe-targets') {
//       return { type: 'binance-probe-targets', targets: [] }
//     }
//     if (req.type === 'export-binance-probe-observations') {
//       return { type: 'binance-probe-observations', observations: [] }
//     }
//     if (
//       req.type === 'report-binance-probe-observation' ||
//       req.type === 'clear-binance-probe-observations'
//     ) {
//       return { type: 'ack' }
//     }
//   }
//   if (req.type === 'get-binance-probe-targets') {
//     const index = (await sessionStore.get('binanceSquareTasks')) ?? {
//       byContentId: {},
//       byAuthorId: {},
//     }
//     return {
//       type: 'binance-probe-targets',
//       targets: reservedBinanceProbeTargets(index),
//     }
//   }
//   if (req.type === 'report-binance-probe-observation') {
//     await appendBinanceProbeObservation(req.observation, options)
//     return { type: 'ack' }
//   }
//   if (req.type === 'export-binance-probe-observations') {
//     return {
//       type: 'binance-probe-observations',
//       observations: await liveBinanceProbeObservations(options),
//     }
//   }
//   if (req.type === 'clear-binance-probe-observations') {
//     await withBinanceProbeStorage(() =>
//       sessionStore.set('binanceSquareProbeObservations', []),
//     )
//     return { type: 'ack' }
//   }
//   return null
// }
//
function engagementReward(c: {
  myExpectedReward?: number | null
  expectedReward?: number | null
}): number | null {
  return c.myExpectedReward ?? c.expectedReward ?? null
}

/**
 * 把 plugin token 脱敏成 popup 展示用的形式:
 *   lhdao_pk_aBcD...xyz8f3d  →  lhdao_pk_••••••••8f3d
 *
 * 保留 prefix 标识(让用户一眼认出"是个 lhdao_pk_ token")+ 末 4 字符
 * (足够用户判断"是不是我刚粘贴的那个"),中间一律 8 个 bullet。
 */
function maskToken(token: string): string {
  if (!token) return ''
  if (token.length < 13) return token // 太短无法 mask
  const prefix = token.startsWith('lhdao_pk_') ? 'lhdao_pk_' : token.slice(0, 4)
  const suffix = token.slice(-4)
  return `${prefix}••••••••${suffix}`
}

/**
 * Background service worker.
 *
 *   - 首次自动加载 / popup 手动同步 → syncTasks() 拉取任务进 sessionStore
 *   - content script 来 RPC → 响应任务查询 / 处理 chip 点击 reserve+verify
 *   - 任务列表更新后广播 'tasks-updated',content script 收到立刻 rescan
 */
export default defineBackground(() => {
  console.log('[lhdao] background worker booted')

  // 清除旧版本的轮询；首次打开弹窗或 X 页面读取数据时才初始化。
  void chrome.alarms.clear(ALARM_NAME)

  chrome.windows.onRemoved.addListener((id) => {
    void closeAnalyticsCaptureWindow(id).catch(() => {})
  })
  chrome.tabs.onRemoved.addListener((id) => {
    void closeAnalyticsCaptureTab(id).catch(() => {})
  })

  if (isLighthouse3Endpoint(connectionEndpoint)) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name.startsWith('selected-inline-expire:'))
        void expireInlineAnalytics(Number(alarm.name.split(':')[1])).catch(
          () => {},
        )
    })
    const busy = new Set<number>()
    chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
      const tabId = sender.tab?.id
      const prefix = WEB_ENDPOINT.replace(/\/$/, '') + '/'
      if (
        sender.id ||
        sender.frameId !== 0 ||
        tabId === undefined ||
        !sender.url?.startsWith(prefix) ||
        !sender.tab?.url?.startsWith(prefix) ||
        msg?.channel !== 'lh3-selected' ||
        !/^[a-zA-Z0-9_]{1,15}$/.test(msg.username ?? '')
      )
        return
      const handle = async () => {
        if (msg.action === 'status')
          return {
            protocol: 1,
            code: msg.pair && completedPair === msg.pair ? 'PAIRED' : undefined,
            connected: !!(await localStore.get('apiToken')),
            phase: await inlineAnalyticsStatus(tabId, msg.username, false),
          }
        if (busy.has(tabId)) return { error: 'BUSY' }
        busy.add(tabId)
        try {
          if (msg.action === 'pair') return await startPairing(true)
          if (msg.action === 'start') {
            if (await inlineAnalyticsStatus(tabId, msg.username, true))
              return { ok: true }
            return await startAnalyticsCapture(msg.username, sender, true)
          }
          return { error: 'INVALID_REQUEST' }
        } finally {
          busy.delete(tabId)
        }
      }
      void handle().then(reply, () => reply({ error: 'NETWORK' }))
      return true
    })
  }

  onMessage(async (req, sender): Promise<MsgResponse> => {
    if (req.type === 'x-analytics-progress')
      return reportAnalyticsCapture(sender, req.phase, req.message, req.details)
    if (req.type === 'x-analytics-window-action')
      return analyticsWindowAction(sender, req.tabId, req.action)
    if (req.type === 'start-x-analytics-capture')
      return startAnalyticsCapture(req.twitterUsername, sender)
    if (req.type === 'claim-x-analytics-capture')
      return claimAnalyticsCapture(sender)
    if (
      sender.id === chrome.runtime.id &&
      ((req.type === 'get-popup-data' &&
        !sender.tab &&
        sender.url === chrome.runtime.getURL('popup.html')) ||
        ((req.type === 'get-tasks-snapshot' ||
          req.type === 'get-sidebar-data' ||
          req.type === 'get-balance') &&
          sender.tab &&
          /^https:\/\/(?:x|twitter)\.com\//.test(sender.url ?? '')))
    )
      await syncInitialTasks()

    if (
      req.type === 'get-x-analytics-status' ||
      req.type === 'save-x-analytics'
    ) {
      const senderUrl = sender.tab?.url ?? sender.url ?? ''
      if (
        sender.id !== chrome.runtime.id ||
        sender.frameId !== 0 ||
        !/^https:\/\/(?:x|twitter)\.com\/i\/account_analytics(?:[/?#]|$)/.test(
          senderUrl,
        )
      ) {
        return {
          type: 'x-analytics-save-result',
          ok: false,
          code: 'INCOMPLETE',
        }
      }
      try {
        const status = await gql<XAnalyticsStatusResult>(MY_X_ANALYTICS_QUERY)
        if (req.type === 'get-x-analytics-status') {
          return {
            type: 'x-analytics-status',
            twitterUserId: status.myXAnalytics.twitterUserId,
            twitterUsername: status.myXAnalytics.twitterUsername,
            completed: status.myXAnalytics.completed,
          }
        }
        const pending =
          sender.tab?.id === undefined
            ? null
            : await pendingAnalyticsCapture(sender.tab.id)
        if (
          !pending?.claimed ||
          pending.runId !== req.runId ||
          ['error', 'retrying'].includes(pending.phase)
        )
          return {
            type: 'x-analytics-save-result',
            ok: false,
            code: 'INCOMPLETE',
            message: '本次采集会话已失效，请返回 Lighthouse 重新开始采集。',
          }
        const observed = req.twitterUsername.toLowerCase()
        const bound = status.myXAnalytics.twitterUsername?.toLowerCase() ?? null
        if (
          !status.myXAnalytics.twitterUserId ||
          !bound ||
          pending.twitterUserId !== status.myXAnalytics.twitterUserId ||
          observed !== bound ||
          (pending && pending.twitterUsername !== bound)
        ) {
          return {
            type: 'x-analytics-save-result',
            ok: false,
            code: 'WRONG_X_ACCOUNT',
          }
        }
        const { type: _type, runId, ...payload } = req
        if (!(await retainAnalyticsSave(sender.tab!.id!, runId, payload)))
          return {
            type: 'x-analytics-save-result',
            ok: false,
            code: 'INCOMPLETE',
            message: '采集会话已更新，请返回 Lighthouse 重新开始。',
          }
        const result = await gql<SaveXAnalyticsResult, SaveXAnalyticsVars>(
          SAVE_X_ANALYTICS_MUTATION,
          {
            input: {
              captureId: req.captureId,
              twitterUserId: status.myXAnalytics.twitterUserId,
              twitterUsername: observed,
              periodStart: req.periodStart,
              periodEnd: req.periodEnd,
              capturedAt: req.capturedAt,
              metrics: req.metrics,
            },
          },
        )
        if (sender.tab?.id !== undefined)
          await finishAnalyticsCapture(sender.tab.id, req.runId).catch(() => {})
        return {
          type: 'x-analytics-save-result',
          ok: true,
          savedAt: result.saveXAnalytics.savedAt,
        }
      } catch (error) {
        if (error instanceof GqlError) {
          const codes = error.graphqlErrors?.map(
            (item) => item.extensions?.code ?? item.message,
          ) ?? [error.message]
          if (
            codes.some((value) => String(value).includes('X_ACCOUNT_MISMATCH'))
          )
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'WRONG_X_ACCOUNT',
            }
          const analyticsError = error.graphqlErrors?.find(
            (item) => item.extensions?.code === 'X_ANALYTICS_INCOMPLETE',
          )
          if (
            codes.some((value) =>
              String(value).includes('X_ANALYTICS_INCOMPLETE'),
            )
          )
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'INCOMPLETE',
              ...(analyticsError?.extensions?.publicError === true &&
              analyticsError.message.length <= 240
                ? { message: analyticsError.message }
                : {}),
            }
          if (
            error.httpStatus === 401 ||
            error.httpStatus === 403 ||
            codes.some((code) =>
              [
                'UNAUTHENTICATED',
                'FORBIDDEN',
                'PLUGIN_DEVICE_DENIED',
                'PLUGIN_TOKEN_REVOKED',
              ].includes(String(code)),
            )
          )
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'NO_TOKEN',
              message:
                '插件授权已失效或无权访问，请重新连接 Lighthouse 后重试。',
            }
          if (error.httpStatus === 429)
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'NETWORK',
              retryable: false,
              message: '保存请求过于频繁，已暂停自动重试，请稍后再试。',
            }
          if (
            codes.some((code) =>
              ['BAD_USER_INPUT', 'GRAPHQL_VALIDATION_FAILED'].includes(
                String(code),
              ),
            )
          )
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'INCOMPLETE',
              message: '保存请求校验未通过，请重新采集；仍失败请联系支持。',
            }
          if (error.kind === 'CLIENT')
            return {
              type: 'x-analytics-save-result',
              ok: false,
              code: 'NO_TOKEN',
            }
        }
        return {
          type: 'x-analytics-save-result',
          ok: false,
          code: 'NETWORK',
        }
      }
    }
    //     const binanceProbeResponse = await handleBinanceProbeRequest(req)
    //     if (binanceProbeResponse) return binanceProbeResponse

    if (req.type === 'get-tasks-for-tweet') {
      const snapshot = await readTasksSnapshot()
      return { type: 'tasks', tasks: snapshot.byTweet[req.tweetId] ?? [] }
    }
    if (req.type === 'get-tasks-for-author') {
      const snapshot = await readTasksSnapshot()
      const handle = req.authorHandle.toLowerCase()
      return { type: 'tasks', tasks: snapshot.byAuthor[handle] ?? [] }
    }
    if (req.type === 'get-tasks-snapshot') {
      return readTasksSnapshot()
    }
    if (req.type === 'get-current-task-snapshot') {
      const url = sender.tab?.url ?? sender.url ?? ''
      if (
        sender.id !== chrome.runtime.id ||
        !sender.tab ||
        sender.frameId !== 0 ||
        !/^https:\/\/(?:x|twitter)\.com\//.test(url) ||
        extractTweetIdFromUrl(url) !== req.tweetId
      )
        return { type: 'ack' }
      await syncTasks(true)
      return readTasksSnapshot()
    }
    if (req.type === 'get-current-follow-task-snapshot') {
      const url = sender.url ?? sender.tab?.url ?? ''
      const profile = url.match(
        /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/,
      )
      if (
        sender.id !== chrome.runtime.id ||
        !sender.tab ||
        sender.frameId !== 0 ||
        !profile ||
        profile[1].toLowerCase() !== req.authorHandle?.toLowerCase()
      )
        return { type: 'ack' }
      await syncTasks(true)
      return readTasksSnapshot()
    }
    if (req.type === 'get-captured-actions') {
      // [网页 gate] 返回某 campaign 已捕获的动作类型。网页验证前预检:没捕获就
      // 直接判「未检测到动作」失败,不走异步乐观提交。tweetId 作别名兜底(捕获
      // 可能挂在另一 campaign 键上,按推文 id 扫一遍)。
      const cap = (await sessionStore.get('capturedActions')) ?? {}
      const types = new Set<string>()
      for (const a of cap[req.campaignId] ?? []) types.add(a.actionType)
      if (req.tweetId) {
        for (const acts of Object.values(cap)) {
          for (const a of acts) {
            if (a.tweetId === req.tweetId) types.add(a.actionType)
          }
        }
      }
      const pending = await getRawCapturedActions()
      if (pending.length > 0) {
        const byTweet = (await sessionStore.get('tasksByTweetId')) ?? {}
        const byAuthor = (await sessionStore.get('tasksByAuthorHandle')) ?? {}
        for (const raw of pending) {
          const mapped = mapCaptureToCampaigns(raw, { byTweet, byAuthor })
          if (mapped.some((m) => m.campaignId === req.campaignId)) {
            types.add(raw.actionType)
            continue
          }
          // 如果任务快照仍然慢半拍,网页 gate 至少能通过同 tweetId 的
          // tweet-level 动作预检;真正发奖仍会在 proof/worker 层按 campaign 校验。
          if (req.tweetId && raw.tweetId === req.tweetId) {
            types.add(raw.actionType)
          }
        }
      }
      return { type: 'captured-actions', actions: Array.from(types) }
    }
    if (req.type === 'submit-task') {
      return submitTask(req.campaignId)
    }
    if (req.type === 'reserve-task') {
      return reserveOnly(
        req.campaignId,
        req.confirmCascade,
        req.confirmedCascadeTier,
      )
    }
    if (req.type === 'verify-task') {
      return verifyOnly(req.campaignId)
    }
    if (req.type === 'promote-tweet') {
      return promoteTweetHandler(req)
    }
    if (req.type === 'get-current-engagement-prices') {
      return currentEngagementMarketPricesHandler(req)
    }
    if (req.type === 'preview-promote-tweet-pricing') {
      return previewPromoteTweetPricingHandler(req)
    }
    if (req.type === 'get-balance') {
      return readBalanceData()
    }
    if (req.type === 'record-dwell') {
      // fire-and-forget: 失败不影响用户,只 console.warn
      void recordDwell(
        req.tweetId,
        req.durationMs,
        req.tweetUrl ?? null,
        req.authorHandle ?? null,
      )
      return { type: 'ack' }
    }
    if (req.type === 'report-engagement-capture') {
      // fire-and-forget:非资金影子上报,失败静默(同 record-dwell)
      void handleEngagementCapture(req, req.capturedAt)
      return { type: 'ack' }
    }
    if (req.type === 'get-active-campaigns') {
      return readActiveCampaignsData()
    }
    if (req.type === 'get-sidebar-data') {
      return readSidebarData()
    }
    if (req.type === 'has-token') {
      const token = await localStore.get('apiToken')
      return { type: 'token-status', configured: !!token }
    }
    if (req.type === 'get-popup-data') {
      return readPopupData()
    }
    if (req.type === 'open-task-hall') {
      // [B3] 验证成功后去任务广场:先查已开的本站标签页——
      //   已在任务广场(/campaigns)→ 直接聚焦(不 reload);
      //   有本站其它页 → 复用该标签,聚焦并导航到 /campaigns;
      //   都没有 → 才新建标签。避免每次验证都堆一个新标签。
      // URL 由后台自算(不接收 content 传入的任意 url)。查标签 URL 依赖
      // WEB_ENDPOINT 的 host_permission(见 wxt.config)。
      await openTaskHall()
      return { type: 'ack' }
    }
    if (req.type === 'open-campaign') {
      // [profile 关注卡] 验证成功后跳该 campaign 详情页(任务观察界面)。同
      // openTaskHall 的复用逻辑,只是 URL 带上 campaignId。
      await openCampaignDetail(req.campaignId)
      return { type: 'ack' }
    }
    if (req.type === 'force-sync') {
      // 显式刷新只接受弹窗按钮，网页不能触发重复完整查询。
      if (
        sender.id !== chrome.runtime.id ||
        sender.tab ||
        sender.url !== chrome.runtime.getURL('popup.html')
      ) {
        return {
          type: 'sync-result',
          ok: false,
          error: '请在插件弹窗中点击同步任务',
        }
      }
      await syncTasks()
      const err = await sessionStore.get('lastSyncError')
      const httpStatus = await sessionStore.get('lastSyncHttpStatus')
      if (err) {
        return {
          type: 'sync-result',
          ok: false,
          error: err,
          httpStatus: httpStatus ?? undefined,
        }
      }
      const map = (await sessionStore.get('tasksByTweetId')) ?? {}
      let taskCount = 0
      let tweetCount = 0
      for (const arr of Object.values(map)) {
        if (arr.length > 0) {
          tweetCount += 1
          taskCount += arr.length
        }
      }
      return {
        type: 'sync-result',
        ok: true,
        lastSyncAt: (await sessionStore.get('lastSyncAt')) ?? Date.now(),
        taskCount,
        tweetCount,
      }
    }
    // ── Lighthouse member lookup(灯塔成员识别) ──────────────────────
    if (req.type === 'check-lighthouse-members') {
      const members = await checkLighthouseMembers(req.handles)
      return { type: 'lighthouse-members-result', members }
    }
    // ── Extension Pairing (一键登录) ─────────────────────────────────
    if (req.type === 'start-pairing') {
      const r = await startPairing()
      if (r.ok) return { type: 'pairing-started', ok: true, code: r.code }
      return { type: 'pairing-started', ok: false, reason: r.reason }
    }
    if (req.type === 'cancel-pairing') {
      await cancelPairing()
      return { type: 'ack' }
    }
    if (req.type === 'get-pairing-status') {
      return { type: 'pairing-status-result', state: pairingState }
    }
    return { type: 'ack' }
  })

  // token 切换时清理旧账户缓存；弹窗或 X 页面读取时加载新账户快照。
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'apiToken' in changes) {
      void handleTaskTokenChange()
    }
  })
})

// ── sync ─────────────────────────────────────────────────────────────

async function readOwnedSessionSnapshot<T>(
  read: () => Promise<T>,
): Promise<{ token: string | null; owned: boolean; value: T | null }> {
  const generation = syncGeneration
  await syncReset
  const token = await localStore.get('apiToken')
  const [sources, value] = await Promise.all([
    sessionStore.get('engagementSources'),
    read(),
  ])
  const owner = token ? await sha256Hex(token) : null
  const currentToken = await localStore.get('apiToken')
  const owned =
    owner != null &&
    sources?.owner === owner &&
    currentToken === token &&
    generation === syncGeneration
  return { token: currentToken, owned, value: owned ? value : null }
}

export async function readBalanceData(): Promise<
  Extract<MsgResponse, { type: 'balance-result' }>
> {
  const snapshot = await readOwnedSessionSnapshot(() =>
    sessionStore.get('userProfile'),
  )
  return {
    type: 'balance-result',
    balance: snapshot.value?.newLux ?? null,
  }
}

export async function readActiveCampaignsData(): Promise<
  Extract<MsgResponse, { type: 'active-campaigns' }>
> {
  const snapshot = await readOwnedSessionSnapshot(() =>
    sessionStore.get('activeCampaigns'),
  )
  return {
    type: 'active-campaigns',
    campaigns: snapshot.value ?? [],
  }
}

export async function readSidebarData(): Promise<
  Extract<MsgResponse, { type: 'sidebar-data' }>
> {
  const snapshot = await readOwnedSessionSnapshot(async () => {
    const [profile, tweetCampaigns, lighthouseSelectedStatus, activeCampaigns] =
      await Promise.all([
        sessionStore.get('userProfile'),
        sessionStore.get('tweetCampaigns'),
        sessionStore.get('lighthouseSelectedStatus'),
        sessionStore.get('activeCampaigns'),
      ])
    return {
      profile,
      tweetCampaigns,
      lighthouseSelectedStatus,
      activeCampaigns,
    }
  })
  const tokenConfigured = !!snapshot.token
  if (!snapshot.owned || !snapshot.value) {
    return {
      type: 'sidebar-data',
      profile: null,
      tweetCampaigns: null,
      tokenConfigured,
      lighthouseSelectedStatus: tokenConfigured ? 'loading' : 'unavailable',
    }
  }
  const { profile, tweetCampaigns } = snapshot.value
  const lighthouseSelectedStatus: LighthouseSelectedStatus =
    snapshot.value.lighthouseSelectedStatus ??
    (typeof profile?.lighthouseSelected === 'boolean' ? 'available' : 'loading')
  return {
    type: 'sidebar-data',
    profile: profile ?? null,
    tweetCampaigns: tweetCampaigns ?? null,
    activeEngagementCount: snapshot.value.activeCampaigns?.length ?? 0,
    tokenConfigured,
    lighthouseSelectedStatus,
  }
}

export async function readPopupData(): Promise<
  Extract<MsgResponse, { type: 'popup-data' }>
> {
  const snapshot = await readOwnedSessionSnapshot(async () => {
    const [
      profile,
      map,
      byAuthor,
      lastSyncAt,
      lastSyncError,
      lastSyncHttpStatus,
    ] = await Promise.all([
      sessionStore.get('userProfile'),
      sessionStore.get('tasksByTweetId'),
      sessionStore.get('tasksByAuthorHandle'),
      sessionStore.get('lastSyncAt'),
      sessionStore.get('lastSyncError'),
      sessionStore.get('lastSyncHttpStatus'),
    ])
    return {
      profile,
      map,
      byAuthor,
      lastSyncAt,
      lastSyncError,
      lastSyncHttpStatus,
    }
  })
  const empty = {
    profile: null,
    map: {} as Record<string, CampaignTaskCache[]>,
    byAuthor: {} as Record<string, CampaignTaskCache[]>,
    lastSyncAt: null,
    lastSyncError: null,
    lastSyncHttpStatus: null,
  }
  const values = snapshot.value ?? empty
  let taskCount = 0
  let tweetCount = 0
  for (const arr of Object.values(values.map ?? {})) {
    if (arr.length > 0) {
      tweetCount += 1
      taskCount += arr.length
    }
  }
  const countedFollows = new Set(
    Object.values(values.map ?? {})
      .flat()
      .filter((task) => task.actionType === 'FOLLOW')
      .map((task) => task.campaignId),
  )
  for (const task of Object.values(values.byAuthor ?? {}).flat()) {
    if (task.actionType === 'FOLLOW' && !countedFollows.has(task.campaignId)) {
      countedFollows.add(task.campaignId)
      taskCount++
    }
  }
  return {
    type: 'popup-data',
    hasToken: !!snapshot.token,
    tokenMasked: snapshot.token ? maskToken(snapshot.token) : null,
    profile: values.profile ?? null,
    taskCount,
    tweetCount,
    lastSyncAt: values.lastSyncAt ?? null,
    lastSyncError: values.lastSyncError ?? null,
    lastSyncHttpStatus: values.lastSyncHttpStatus ?? null,
  }
}

export async function readTasksSnapshot(): Promise<
  Extract<MsgResponse, { type: 'tasks-snapshot' }>
> {
  const snapshot = await readOwnedSessionSnapshot(async () => {
    const [byTweet, byAuthor, lastSyncAt, lastSyncError] = await Promise.all([
      sessionStore.get('tasksByTweetId'),
      sessionStore.get('tasksByAuthorHandle'),
      sessionStore.get('lastSyncAt'),
      sessionStore.get('lastSyncError'),
    ])
    return { byTweet, byAuthor, lastSyncAt, lastSyncError }
  })
  if (!snapshot.owned || !snapshot.value) {
    return {
      type: 'tasks-snapshot',
      byTweet: {},
      byAuthor: {},
      ready: !snapshot.token,
      tokenConfigured: !!snapshot.token,
    }
  }
  return {
    type: 'tasks-snapshot',
    byTweet: snapshot.value.byTweet ?? {},
    byAuthor: snapshot.value.byAuthor ?? {},
    ready: snapshot.value.lastSyncAt != null,
    tokenConfigured: true,
    syncFailed: snapshot.value.lastSyncError != null,
  }
}

let syncGeneration = 0
let syncRequestSequence = 0
let syncInFlight: {
  token: string | null
  generation: number
  reservedOnly: boolean
  readStartedSequence: number | null
  promise: Promise<void>
} | null = null
let syncReset: Promise<void> = Promise.resolve()
let initialTaskLoad: Promise<void> | null = null

function syncInitialTasks(): Promise<void> {
  initialTaskLoad ??= loadInitialTasks()
  return initialTaskLoad
}

async function loadInitialTasks(): Promise<void> {
  const generation = syncGeneration
  await syncReset
  const token = await localStore.get('apiToken')
  if (!token) return
  const owner = await sha256Hex(token)
  const cached = await sessionStore.get('engagementSources')
  if (
    generation !== syncGeneration ||
    (await localStore.get('apiToken')) !== token ||
    cached?.owner === owner
  )
    return
  // Sources also record an empty or failed attempt; worker wakes must not retry it.
  await syncTasks()
}

async function clearTaskCache(): Promise<void> {
  await sessionStore.patch({
    engagementSources: null,
    tasksByTweetId: {},
    tasksByAuthorHandle: {},
    //     binanceSquareTasks: { byContentId: {}, byAuthorId: {} },
    activeCampaigns: [],
    tweetCampaigns: [],
    userProfile: null,
    lighthouseSelectedStatus: null,
    capturedActions: {},
    rawCapturedActions: [],
    lastSyncAt: null,
    lastSyncError: null,
    lastSyncHttpStatus: null,
  })
  broadcastToContent({ type: 'tasks-updated' })
}

/** Invalidate immediately, including A -> B -> A transitions while requests run. */
export function handleTaskTokenChange(): Promise<void> {
  syncGeneration++
  syncInFlight = null
  initialTaskLoad = null
  syncReset = syncReset.then(clearTaskCache)
  return syncReset
}

/** Apply a successful mutation to the owned snapshot without another GraphQL sync. */
function updateCachedEngagement(
  campaignId: string,
  change: 'reserve' | 'verify',
  token: string | null,
  generation: number,
): Promise<void> {
  const update = syncReset.then(async () => {
    if (!token || generation !== syncGeneration) return
    if (syncInFlight?.token === token) await syncInFlight.promise
    if (
      generation !== syncGeneration ||
      (await localStore.get('apiToken')) !== token
    )
      return
    const [sources, byTweet, byAuthor, activeCampaigns] = await Promise.all([
      sessionStore.get('engagementSources'),
      sessionStore.get('tasksByTweetId'),
      sessionStore.get('tasksByAuthorHandle'),
      sessionStore.get('activeCampaigns'),
    ])
    if (sources?.owner !== (await sha256Hex(token))) return
    const matching =
      sources.reserved.find((item) => item.id === campaignId) ??
      sources.available.find((item) => item.id === campaignId)
    const updateIndex = (index: Record<string, CampaignTaskCache[]>) => {
      const next: Record<string, CampaignTaskCache[]> = {}
      for (const [key, rows] of Object.entries(index)) {
        const updated =
          change === 'reserve'
            ? rows.map((row) =>
                row.campaignId === campaignId
                  ? { ...row, reserved: true }
                  : row,
              )
            : rows.filter((row) => row.campaignId !== campaignId)
        if (updated.length) next[key] = updated
      }
      return next
    }
    if (
      !matching &&
      ![...Object.values(byTweet ?? {}), ...Object.values(byAuthor ?? {})]
        .flat()
        .some((row) => row.campaignId === campaignId)
    )
      return
    if (
      generation !== syncGeneration ||
      (await localStore.get('apiToken')) !== token
    )
      return
    await sessionStore.patch({
      engagementSources: {
        owner: sources.owner,
        available: sources.available.filter((item) => item.id !== campaignId),
        reserved:
          change === 'reserve'
            ? matching
              ? [
                  ...sources.reserved.filter((item) => item.id !== campaignId),
                  matching,
                ]
              : sources.reserved
            : sources.reserved.filter((item) => item.id !== campaignId),
      },
      tasksByTweetId: updateIndex(byTweet ?? {}),
      tasksByAuthorHandle: updateIndex(byAuthor ?? {}),
      activeCampaigns:
        change === 'verify'
          ? (activeCampaigns ?? []).filter(
              (item) => item.campaignId !== campaignId,
            )
          : (activeCampaigns ?? []),
    })
    if (
      generation === syncGeneration &&
      (await localStore.get('apiToken')) === token
    )
      broadcastToContent({ type: 'tasks-updated' })
  })
  syncReset = update.catch(() => {})
  return update
}

export async function syncTasks(
  reservedOnly = false,
  requestSequence = ++syncRequestSequence,
): Promise<void> {
  const generation = syncGeneration
  await syncReset
  const token = await localStore.get('apiToken')
  if (generation !== syncGeneration) return
  if (syncInFlight?.token === token && syncInFlight.generation === generation) {
    if (
      syncInFlight.reservedOnly === reservedOnly &&
      (!reservedOnly ||
        syncInFlight.readStartedSequence === null ||
        syncInFlight.readStartedSequence >= requestSequence)
    )
      return syncInFlight.promise
    // Share only reservation reads dispatched after this visit request. An
    // earlier read can miss a website reservation made while it was in flight.
    await syncInFlight.promise
    if (generation !== syncGeneration) return
    return syncTasks(reservedOnly, requestSequence)
  }
  if (reservedOnly && token) {
    const cached = await sessionStore.get('engagementSources')
    if (cached?.owner !== (await sha256Hex(token))) reservedOnly = false
    if (generation !== syncGeneration) return
    // Another caller may have started a sync while storage/hash were awaited.
    if (syncInFlight?.token === token && syncInFlight.generation === generation)
      return syncTasks(reservedOnly, requestSequence)
  }
  // A force-sync can arrive before storage.onChanged is delivered.
  if (syncInFlight && syncInFlight.token !== token) syncGeneration++
  const flight = {
    token,
    generation: syncGeneration,
    reservedOnly,
    readStartedSequence: null as number | null,
    promise: Promise.resolve(),
  }
  flight.promise = performSyncTasks(
    token,
    flight.generation,
    reservedOnly,
    () => {
      flight.readStartedSequence = syncRequestSequence
    },
  ).finally(() => {
    if (syncInFlight === flight) syncInFlight = null
  })
  syncInFlight = flight
  return flight.promise
}

async function performSyncTasks(
  token: string | null,
  generation: number,
  reservedOnly: boolean,
  onReadStarted: () => void,
): Promise<void> {
  const isCurrent = async () => {
    const currentToken = await localStore.get('apiToken')
    return generation === syncGeneration && currentToken === token
  }
  const owner = token ? await sha256Hex(token) : null
  let cached = await sessionStore.get('engagementSources')
  if (!(await isCurrent())) return
  if (!token || cached?.owner !== owner) {
    await clearTaskCache()
    cached = null
    if (!(await isCurrent())) return
  }
  if (!token || !owner) {
    await sessionStore.patch({ lastSyncError: 'No API token configured' })
    return
  }
  const cachedProfile = await sessionStore.get('userProfile')
  const cachedGuideStatuses = new Map(
    reservedOnly
      ? (
          await Promise.all([
            sessionStore.get('tasksByTweetId'),
            sessionStore.get('tasksByAuthorHandle'),
            sessionStore.get('activeCampaigns'),
          ])
        ).flatMap((index) =>
          (Array.isArray(index)
            ? index
            : Object.values(index ?? {}).flat()
          ).map((task) => [task.campaignId, task.commentGuideStatus] as const),
        )
      : [],
  )

  onReadStarted()
  const [engRes, reservedRes, tweetsRes, meRes] = await Promise.allSettled([
    reservedOnly
      ? Promise.resolve({ availableEngagements: cached?.available ?? [] })
      : gql<AvailableEngagementsResult>(MANUAL_AVAILABLE_ENGAGEMENTS_QUERY),
    gql<MyReservedEngagementsResult>(MANUAL_MY_RESERVED_ENGAGEMENTS_QUERY),
    reservedOnly
      ? Promise.resolve({ availableTweets: [] })
      : gql<AvailableTweetsResult>(MANUAL_AVAILABLE_TWEETS_QUERY),
    reservedOnly ? Promise.resolve({ me: null }) : gql<MeResult>(ME_QUERY),
  ])
  if (!(await isCurrent())) return

  const available =
    engRes.status === 'fulfilled'
      ? engRes.value.availableEngagements
      : (cached?.available ?? [])
  const reserved =
    reservedRes.status === 'fulfilled'
      ? reservedRes.value.myReservedEngagements
      : (cached?.reserved ?? [])
  // During a partial refresh, a missing order may have moved to the failed source.
  const incomplete =
    engRes.status === 'rejected' || reservedRes.status === 'rejected'
  const retained = incomplete
    ? [...(cached?.available ?? []), ...(cached?.reserved ?? [])]
    : []
  // A fresh order wins over a failed source's old copy during reservation changes.
  const fresh = new Set(
    [
      ...(!reservedOnly && engRes.status === 'fulfilled' ? available : []),
      ...(reservedRes.status === 'fulfilled' ? reserved : []),
    ].map((c) => c.id),
  )
  const stale = new Set(
    [
      ...retained,
      ...(engRes.status === 'rejected' ? available : []),
      ...(reservedRes.status === 'rejected' ? reserved : []),
    ]
      .filter((c) => !fresh.has(c.id))
      .map((c) => c.id),
  )
  const merged = [
    ...new Map(
      [
        ...retained,
        ...available,
        ...reserved,
        ...(engRes.status === 'fulfilled' ? available : []),
        ...(reservedRes.status === 'fulfilled' ? reserved : []),
      ].map((c) => [c.id, c]),
    ).values(),
  ]
  const reservedIds = new Set(reserved.map((c) => c.id))
  const { byTweet, byAuthor } = flattenTasks(merged, reservedIds)
  const activeCampaigns = buildActiveCampaignSummaries(merged)
  for (const task of [
    ...Object.values(byTweet).flat(),
    ...Object.values(byAuthor).flat(),
    ...activeCampaigns,
  ]) {
    if (stale.has(task.campaignId)) {
      task.commentGuideStatus =
        task.commentGuide === undefined ? 'unavailable' : 'stale'
    } else if (
      reservedOnly &&
      !reservedIds.has(task.campaignId) &&
      cachedGuideStatuses.has(task.campaignId)
    ) {
      task.commentGuideStatus = cachedGuideStatuses.get(task.campaignId)
    }
  }
  const failure =
    engRes.status === 'rejected'
      ? engRes
      : reservedRes.status === 'rejected'
        ? reservedRes
        : null
  const reason = failure?.reason
  const values: Parameters<typeof sessionStore.patch>[0] = {
    engagementSources: {
      owner,
      available: incomplete
        ? [
            ...new Map(
              [...(cached?.available ?? []), ...available].map((c) => [
                c.id,
                c,
              ]),
            ).values(),
          ]
        : available,
      reserved: incomplete
        ? [
            ...new Map(
              [...(cached?.reserved ?? []), ...reserved].map((c) => [c.id, c]),
            ).values(),
          ]
        : reserved,
    },
    tasksByTweetId: byTweet,
    tasksByAuthorHandle: byAuthor,
    //     binanceSquareTasks: indexBinanceSquareTasks(merged, reservedIds),
    activeCampaigns,
    lastSyncError: failure
      ? reason instanceof Error
        ? reason.message
        : String(reason)
      : null,
    lastSyncHttpStatus:
      reason instanceof GqlError ? (reason.httpStatus ?? null) : null,
  }
  if (
    (!reservedOnly && engRes.status === 'fulfilled') ||
    reservedRes.status === 'fulfilled'
  )
    values.lastSyncAt = Date.now()
  if (!reservedOnly) {
    values.lighthouseSelectedStatus =
      meRes.status === 'fulfilled' &&
      typeof meRes.value.me?.lighthouseSelected === 'boolean'
        ? 'available'
        : 'unavailable'
  }
  if (!reservedOnly && tweetsRes.status === 'fulfilled')
    values.tweetCampaigns = buildTweetCampaignSummaries(
      tweetsRes.value.availableTweets,
    )
  if (!reservedOnly && meRes.status === 'fulfilled' && meRes.value.me) {
    const m = meRes.value.me
    values.userProfile = {
      id: m.id,
      displayName: m.nickname ?? m.username ?? m.twitterUsername ?? null,
      avatar: m.avatar ?? null,
      twitterHandle: m.twitterUsername ?? null,
      tier: m.tier ?? null,
      newLux: parseNumber(m.newLux),
      todayEarnings: m.todayEarnings ?? null,
      ...(typeof m.lighthouseSelected === 'boolean'
        ? { lighthouseSelected: m.lighthouseSelected }
        : {}),
    }
  } else if (!reservedOnly && meRes.status === 'rejected' && cachedProfile) {
    const { lighthouseSelected: _staleQualification, ...ordinaryProfile } =
      cachedProfile
    values.userProfile = ordinaryProfile
  } else if (!reservedOnly && meRes.status === 'fulfilled') {
    values.userProfile = null
  }
  // One storage write: no old-session continuation can write another field after reset.
  if (!(await isCurrent())) return
  await sessionStore.patch(values)
  if (!(await isCurrent())) return
  if (
    (!reservedOnly && engRes.status === 'fulfilled') ||
    reservedRes.status === 'fulfilled'
  )
    queueRawCaptureReconcile()
  broadcastToContent({ type: 'tasks-updated' })
}

/**
 * 把 GraphQL response 里可能是 string(GraphQLDecimal)/ number(Float)/
 * null / undefined 的字段统一转 number。无法解析 → null。
 *
 * 用途:`me.newLux` 用 prisma-nestjs-graphql 的 GraphQLDecimal scalar,
 * 实际 wire 上是 string;别的地方有些字段是 Float。前端只想要 number。
 */
function parseNumber(v: unknown): number | null {
  if (v == null) return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * 把后端 availableTweets 整理成 sidebar 列表行数据。
 *
 * - 类型必须是 TWEET(防御性,后端 query 本来就只返 TWEET)
 * - **过滤已参与 (isParticipated) — 用户抢过 / 完成过的不再展示**
 * - **过滤已售罄 (isSoldOut) — 席位满的不再展示(KOL 抢不到了)**
 * - 奖励优先 myExpectedReward(我 tier 下的精确值),fallback expectedReward
 * - brief 优先 description,fallback title,都没就 null
 * - 按 myExpectedReward / expectedReward 降序排,值钱的靠前
 *
 * 后端 `listAvailableTweets` 会返回所有 ACTIVE TWEET campaign(包括用户已抢的
 * 和已售罄的),用 isParticipated / isSoldOut 字段标注。sidebar 是"我现在
 * 还能抢什么"视图,只展示**真正可抢**的。
 */
function buildTweetCampaignSummaries(
  tweets: AvailableTweet[],
): TweetCampaignSummary[] {
  const result: TweetCampaignSummary[] = []
  for (const t of tweets) {
    if (t.type !== 'TWEET') continue
    if (t.isParticipated) continue
    if (t.isSoldOut) continue
    const reward = t.myExpectedReward ?? t.expectedReward ?? 0
    result.push({
      campaignId: t.id,
      projectName: t.projectName ?? null,
      brief: t.description ?? t.title ?? null,
      rewardLux: reward,
      submitClose: t.submitClose ?? null,
      targetUrl: t.targetUrl ?? null,
      ...(t.lighthouseSelectedOnly === undefined
        ? {}
        : { lighthouseSelectedOnly: t.lighthouseSelectedOnly }),
      ...(t.myLighthouseSelectedAtClaim === undefined
        ? {}
        : {
            lighthouseSelectedAtClaim: t.myLighthouseSelectedAtClaim,
          }),
    })
  }
  result.sort((a, b) => b.rewardLux - a.rewardLux)
  return result
}

/**
 * 把后端 engagement 列表整理成 sidebar 卡片用的精简 summary。
 *
 * 跟 flattenTasks 平行:flattenTasks 给推文页 chip 用 (per-tweetId),
 * 这个给 sidebar 列表用 (per-campaign)。两者**字段不同但来源相同**,
 * 一次 sync 同时算好。
 *
 * 过滤:
 *  - 非 ENGAGEMENT 类型
 *  - 没有推文目标且不是有效账户目标的纯 FOLLOW
 *  - actions 全是 unsupported 类型
 */
export function buildActiveCampaignSummaries(
  engagements: AvailableEngagementsResult['availableEngagements'],
): ActiveCampaignSummary[] {
  const result: ActiveCampaignSummary[] = []
  for (const c of engagements) {
    if (c.type !== 'ENGAGEMENT' || c.platform !== 'X') continue
    const tweetId =
      c.tweetId ?? (c.targetUrl ? extractTweetIdFromUrl(c.targetUrl) : null)
    const supportedActions = c.actions.filter(isSupportedXAction)
    if (supportedActions.length === 0) continue

    // dedupe action types
    const actionTypes = Array.from(
      new Set(supportedActions.map((a) => a.actionType)),
    )

    const followOnly = c.actions.every((a) => a.actionType === 'FOLLOW')
    const followHandle = c.targetUsername
      ?.trim()
      .replace(/^@/, '')
      .toLowerCase()
    const validFollowTarget =
      followOnly && !!followHandle && /^[a-z0-9_]{1,15}$/.test(followHandle)
    if ((!tweetId || !c.targetUrl) && !validFollowTarget) continue
    const targetUrl = validFollowTarget
      ? `https://x.com/${followHandle}`
      : c.targetUrl!

    // COMMENT 关键字提示
    const isCommentish = actionTypes.some(
      (t) => t === 'COMMENT' || t === 'COMMENT_LIKE',
    )
    const commentKeyword = isCommentish ? (c.keywords?.[0] ?? null) : null

    // 文本预览 (前 100 字符)
    const tweetPreview = c.tweetText ? c.tweetText.slice(0, 100) : null

    result.push({
      campaignId: c.id,
      rewardLux:
        engagementReward(c) ??
        supportedActions.reduce((acc, a) => acc + a.baseReward, 0),
      actionTypes,
      tweetId,
      targetUrl,
      authorName: c.tweetAuthorName ?? null,
      authorHandle: validFollowTarget
        ? followHandle!
        : (c.tweetAuthorHandle ?? null),
      authorAvatar: c.tweetAuthorAvatar ?? null,
      tweetPreview,
      commentKeyword,
      commentGuide: isCommentish ? c.commentGuide : null,
      commentGuideStatus:
        isCommentish && c.commentGuide === undefined ? 'unavailable' : 'ready',
      ...(c.lighthouseSelectedOnly === undefined
        ? {}
        : { lighthouseSelectedOnly: c.lighthouseSelectedOnly }),
    })
  }
  // 按奖励降序排,高价值任务靠前
  result.sort((a, b) => b.rewardLux - a.rewardLux)
  return result
}

/**
 * 把后端返的 engagement 列表扁平化成两个索引:
 *
 *   byTweet  : tweetId   → tasks[] (LIKE / RT / COMMENT / COMMENT_LIKE)
 *   byAuthor : handle    → tasks[] (FOLLOW)
 *
 * **为什么拆两个索引**:LIKE/RT/COMMENT 绑定到具体推文(tweetId),FOLLOW
 * 绑定到账户(handle)。同一作者的不同推文 article 都需要看到 follow 任务,
 * 用 author handle 索引让 content script O(1) 查询。
 *
 * 同一个 FOLLOW 任务仍然在 byTweet 里存一份(挂在 targetUrl 对应的"代表推文"
 * 上),让用户在 campaign 来源推文上看到合并 chip(Q3:复合任务合并显示)。
 */
export function flattenTasks(
  engagements: AvailableEngagementsResult['availableEngagements'],
  /** 当前用户已预约(RESERVED)的 campaignId 集合(来自 myReservedEngagements)。
   *  标进 task.reserved,让「当前任务」在同推文多单时优先显示已预约的那个。 */
  reservedIds: Set<string> = new Set(),
): {
  byTweet: Record<string, CampaignTaskCache[]>
  byAuthor: Record<string, CampaignTaskCache[]>
} {
  const byTweet: Record<string, CampaignTaskCache[]> = {}
  const byAuthor: Record<string, CampaignTaskCache[]> = {}

  for (const c of engagements) {
    if (c.type !== 'ENGAGEMENT' || c.platform !== 'X') continue
    const tweetId = c.targetUrl ? extractTweetIdFromUrl(c.targetUrl) : null
    // 注意:FOLLOW-only campaign 也可能没有 targetUrl(纯粹是关注账户,
    // 没有"代表推文")。所以 tweetId null 不能直接 skip 整条 campaign,
    // 要看 FOLLOW action 能否落到 author 索引上。
    const firstKeyword = c.keywords?.[0] ?? null
    const supportedActions = c.actions.filter(isSupportedXAction)
    if (supportedActions.length === 0) continue

    const effectiveTotal = engagementReward(c)
    const perAction =
      effectiveTotal != null ? effectiveTotal / supportedActions.length : null

    const targetUsername = c.targetUsername?.toLowerCase() ?? null

    for (const a of supportedActions) {
      const isCommentish =
        a.actionType === 'COMMENT' || a.actionType === 'COMMENT_LIKE'
      const isFollow = a.actionType === 'FOLLOW'

      const task: CampaignTaskCache = {
        campaignId: c.id,
        // tweetId 可能 null(纯 FOLLOW campaign);byTweet 索引时跳过没 tweetId
        // 的,byAuthor 索引照常落入
        tweetId: tweetId ?? '',
        actionType: a.actionType,
        expectedReward: perAction ?? a.baseReward,
        commentKeyword: isCommentish ? firstKeyword : null,
        commentGuide: isCommentish ? c.commentGuide : null,
        commentGuideStatus:
          isCommentish && c.commentGuide === undefined
            ? 'unavailable'
            : 'ready',
        targetUsername: isFollow ? targetUsername : null,
        authorName: c.tweetAuthorName ?? null,
        authorHandle: c.tweetAuthorHandle ?? null,
        reserved: reservedIds.has(c.id),
        // myReservedEngagements 不 select 该字段(运行时为 undefined)→ false
        timelineOnly: c.timelineOnly === true,
        ...(c.lighthouseSelectedOnly === undefined
          ? {}
          : { lighthouseSelectedOnly: c.lighthouseSelectedOnly }),
        ...(c.myLighthouseSelectedAtClaim === undefined
          ? {}
          : {
              lighthouseSelectedAtClaim: c.myLighthouseSelectedAtClaim,
            }),
      }

      // —— byTweet 索引 ——
      // 所有 supported action(包括 FOLLOW)只要有 tweetId 就挂在那条推文上,
      // 让"来源推文" article 显示完整的复合任务奖励(Q3=a 语义)。
      if (tweetId) {
        const bucket = byTweet[tweetId] ?? []
        bucket.push(task)
        byTweet[tweetId] = bucket
      }

      // —— byAuthor 索引(仅 FOLLOW)——
      // FOLLOW 任务**还要**挂在该作者的所有其他推文上(timeline 上同一作者
      // 的多条推文都要看到 ring + 第一条挂 claim)。LIKE/RT/COMMENT 不进
      // author 索引,因为它们绑定具体推文不能跨推文展示。
      if (isFollow && targetUsername) {
        const bucket = byAuthor[targetUsername] ?? []
        bucket.push(task)
        byAuthor[targetUsername] = bucket
      }
    }
  }
  return { byTweet, byAuthor }
}

// ── submit (reserve + verify) ────────────────────────────────────────

/**
 * Chip 点击的完整流程:
 *   1. reserveEngagementSlot — 占席位
 *      - "Already participated" 视为成功,跳到 verify
 *      - SLOT_FULL / BOT_BLOCKED 直接返回失败,UI 给特定文案
 *   2. verifyEngagement — 系统去 Twitter API 校验是否真做了
 *      - 失败一次,等 5s 重试一次(Twitter API 缓存延迟兜底)
 *      - 第二次还失败就返回错误 code
 *   3. 成功后返回奖励；任务和余额在下次手动同步时刷新
 */
/**
 * 一键推广:调后端 promoteTweet(带 plugin token)建 ENGAGEMENT 商单。
 * 后端按冻结报价 + 余额校验 + 现有手续费处理;前端提交原 quoteId。
 */
export async function promoteTweetHandler(req: {
  tweetUrl: string
  actions: { actionType: string; tierSlots: Record<string, number> }[]
  quoteId: string
  reinvestCount?: number
  lighthouseSelectedOnly?: boolean
  engagementSeatMode?: 'SELECTED_A'
  paymentConfirmations?: {
    requestKey: string
    paymentPreviewToken: string
  }[]
}): Promise<MsgResponse> {
  const token = await localStore.get('apiToken')
  if (!token) {
    return {
      type: 'promote-result',
      ok: false,
      code: 'NO_TOKEN',
      message: '请先在插件 options 配置 plugin token',
    }
  }
  const promoteVariables: PromoteTweetVars = {
    input: {
      quoteId: req.quoteId,
      tweetUrl: req.tweetUrl,
      actions: req.actions,
      lighthouseSelectedOnly: req.lighthouseSelectedOnly === true,
      ...(req.engagementSeatMode === 'SELECTED_A'
        ? { engagementSeatMode: 'SELECTED_A' as const }
        : {}),
      ...(req.paymentConfirmations
        ? { paymentConfirmations: req.paymentConfirmations }
        : {}),
    },
  }
  const promoteKey = spendActionKey('promote', promoteVariables)
  try {
    const data = await gql<PromoteTweetResult, PromoteTweetVars>(
      PROMOTE_TWEET_MUTATION,
      promoteVariables,
      { idempotencyKey: promoteKey },
    )
    const campaignIds = data.promoteTweet.map((c) => c.id)

    // 持续复投:给每个子单建 auto-reinvest 任务(best-effort,失败不影响推广成功)
    let reinvested = false
    if (req.reinvestCount && req.reinvestCount > 0 && campaignIds.length) {
      try {
        for (const id of campaignIds) {
          await gql<CreateAutoReinvestResult, CreateAutoReinvestVars>(
            CREATE_AUTO_REINVEST_MUTATION,
            { input: { campaignId: id, reinvestCount: req.reinvestCount } },
            { idempotencyKey: childSpendActionKey(promoteKey, id) },
          )
        }
        reinvested = true
      } catch (e) {
        console.warn('[lhdao] auto-reinvest setup failed:', e)
      }
    }

    releaseSpendActionKey('promote', promoteVariables)
    return { type: 'promote-result', ok: true, campaignIds, reinvested }
  } catch (e) {
    // 只有确定性失败才换新键。5xx / internal / network / abort 可能发生在
    // 服务端已扣款建单、但成功响应丢失之后，必须保留原键供安全重试。
    if (e instanceof GqlError) {
      releaseSpendActionKeyAfterDefiniteFailure('promote', promoteVariables, e)
    }
    const msg =
      e instanceof GqlError && e.httpStatus === 429
        ? '请求过于频繁，请稍后重试。'
        : e instanceof GqlError
          ? e.message
          : String(e)
    const httpStatus = e instanceof GqlError ? e.httpStatus : undefined
    let code = pluginPricingErrorCode(e)
    if (httpStatus === 401) code = 'TOKEN_INVALID'
    else if (/Insufficient|余额/.test(msg)) code = 'INSUFFICIENT_BALANCE'
    else if (/DUPLICATE/.test(msg)) code = 'DUPLICATE'
    else if (/最低|MIN_BUDGET/.test(msg)) code = 'MIN_BUDGET'
    return { type: 'promote-result', ok: false, code, message: msg }
  }
}

export async function previewPromoteTweetPricingHandler(req: {
  tweetUrl: string
  actions: { actionType: string; tierSlots: Record<string, number> }[]
  lighthouseSelectedOnly?: boolean
  engagementSeatMode?: 'SELECTED_A'
}): Promise<MsgResponse> {
  const token = await localStore.get('apiToken')
  if (!token) {
    return {
      type: 'promote-pricing-result',
      ok: false,
      code: 'NO_TOKEN',
      message: '请先在插件 options 配置 plugin token',
    }
  }
  const variables: PreviewPromoteTweetPricingVars = {
    input: {
      tweetUrl: req.tweetUrl,
      actions: req.actions,
      lighthouseSelectedOnly: req.lighthouseSelectedOnly === true,
      ...(req.engagementSeatMode === 'SELECTED_A'
        ? { engagementSeatMode: 'SELECTED_A' as const }
        : {}),
    },
  }
  try {
    const data = await gql<
      PreviewPromoteTweetPricingResult,
      PreviewPromoteTweetPricingVars
    >(PREVIEW_PROMOTE_TWEET_PRICING_QUERY, variables)
    if (!isPromoteTweetPricingQuote(data.previewPromoteTweetPricing)) {
      return {
        type: 'promote-pricing-result',
        ok: false,
        code: 'PLUGIN_PRICING_RESPONSE_INVALID',
        message: '报价响应无效，请刷新后重试。',
      }
    }
    const quote = data.previewPromoteTweetPricing
    const payment = quote.paymentPreview
    if (
      !payment ||
      !Array.isArray(payment.items) ||
      payment.items.length !== req.actions.length ||
      payment.items.some(
        (item) => !/^[a-f0-9]{64}$/.test(item.paymentPreviewToken),
      )
    ) {
      return {
        type: 'promote-pricing-result',
        ok: false,
        code: 'PLUGIN_PRICING_RESPONSE_INVALID',
        message: '付款预览响应无效，请刷新后重试。',
      }
    }
    if (!payment.canSubmit) {
      return {
        type: 'promote-pricing-result',
        ok: false,
        code: 'PAYMENT_UNAVAILABLE',
        message: '当前余额或付款来源不足，请调整后重新获取报价。',
      }
    }
    return {
      type: 'promote-pricing-result',
      ok: true,
      quote,
      payment,
    }
  } catch (e) {
    const message =
      e instanceof GqlError && e.httpStatus === 429
        ? '请求过于频繁，请稍后重试。'
        : e instanceof GqlError
          ? e.message
          : String(e)
    return {
      type: 'promote-pricing-result',
      ok: false,
      code: pluginPricingErrorCode(e),
      message,
    }
  }
}

const PROMOTE_ACTIONS = new Set<PromoteAction>(['LIKE', 'RT', 'COMMENT'])
const CURRENT_PRICE_TIER_SETS = [
  ['S', 'A', 'B', 'C', 'D'],
  ['S', 'A', 'B', 'C', 'D', 'F'],
] as const
const QUOTE_TIERS = new Set(['A', 'B', 'C', 'D', 'F'])
const MONEY_STRING = /^(?:0|[1-9]\d{0,15})\.\d{8}$/

export async function currentEngagementMarketPricesHandler(req: {
  actions: unknown
}): Promise<MsgResponse> {
  if (!isClosedPromoteActions(req.actions)) {
    return {
      type: 'current-engagement-prices-result',
      ok: false,
      code: 'PLUGIN_CURRENT_PRICES_REQUEST_INVALID',
      message: '当前价格请求无效。',
    }
  }
  const token = await localStore.get('apiToken')
  if (!token) {
    return {
      type: 'current-engagement-prices-result',
      ok: false,
      code: 'NO_TOKEN',
      message: '请先在插件 options 配置 plugin token',
    }
  }
  const variables: CurrentEngagementMarketPricesVars = {
    input: { actions: req.actions },
  }
  try {
    const data = await gql<
      CurrentEngagementMarketPricesResult,
      CurrentEngagementMarketPricesVars
    >(CURRENT_ENGAGEMENT_MARKET_PRICES_QUERY, variables)
    if (
      !isCurrentEngagementMarketPrices(
        data.currentEngagementMarketPrices,
        req.actions,
      )
    ) {
      return {
        type: 'current-engagement-prices-result',
        ok: false,
        code: 'PLUGIN_CURRENT_PRICES_RESPONSE_INVALID',
        message: '当前价格响应无效，请稍后重试。',
      }
    }
    return {
      type: 'current-engagement-prices-result',
      ok: true,
      prices: data.currentEngagementMarketPrices,
    }
  } catch (error) {
    return {
      type: 'current-engagement-prices-result',
      ok: false,
      code: pluginPricingErrorCode(error),
      message: '当前价格暂不可用，请稍后重试。',
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value)
  return (
    actual.length === expected.length &&
    actual.every((key) => expected.includes(key))
  )
}

function isClosedPromoteActions(value: unknown): value is PromoteAction[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= PROMOTE_ACTIONS.size &&
    value.every(
      (action): action is PromoteAction =>
        typeof action === 'string' &&
        PROMOTE_ACTIONS.has(action as PromoteAction),
    ) &&
    new Set(value).size === value.length
  )
}

function isMoneyString(value: unknown): value is string {
  return typeof value === 'string' && MONEY_STRING.test(value)
}

function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    return false
  }
  return new Date(value).toISOString() === value
}

function isCurrentEngagementMarketPrices(
  value: unknown,
  requestedActions: readonly PromoteAction[],
): value is CurrentEngagementMarketPricesResult['currentEngagementMarketPrices'] {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['asOf', 'currency', 'precision', 'lines']) ||
    !isValidDateString(value.asOf) ||
    value.currency !== 'LUX' ||
    value.precision !== 8 ||
    !Array.isArray(value.lines)
  ) {
    return false
  }
  const lines = value.lines
  const tiers = CURRENT_PRICE_TIER_SETS.find(
    (tiers) => lines.length === requestedActions.length * tiers.length,
  )
  if (!tiers) return false
  return lines.every(
    (line, index) =>
      isRecord(line) &&
      hasExactKeys(line, [
        'actionType',
        'tier',
        'pricingSource',
        'unitPrice',
      ]) &&
      line.actionType === requestedActions[Math.floor(index / tiers.length)] &&
      line.tier === tiers[index % tiers.length] &&
      (line.pricingSource === 'PILOT' || line.pricingSource === 'LEGACY') &&
      isMoneyString(line.unitPrice),
  )
}

function isPromoteTweetPricingQuote(
  value: unknown,
): value is PromoteTweetPricingQuote {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'quoteId',
      'priceVersion',
      'currency',
      'precision',
      'quotedAt',
      'expiresAt',
      'principal',
      'feeRate',
      'promotionFee',
      'totalCost',
      'paymentPreview',
      'lines',
    ]) ||
    typeof value.quoteId !== 'string' ||
    value.quoteId.length === 0 ||
    typeof value.priceVersion !== 'string' ||
    value.priceVersion.length === 0 ||
    value.currency !== 'LUX' ||
    value.precision !== 8 ||
    !isValidDateString(value.quotedAt) ||
    !isValidDateString(value.expiresAt) ||
    !isMoneyString(value.principal) ||
    !isMoneyString(value.feeRate) ||
    !isMoneyString(value.promotionFee) ||
    !isMoneyString(value.totalCost) ||
    !Array.isArray(value.lines) ||
    value.lines.length === 0
  ) {
    return false
  }
  return value.lines.every((line) => {
    if (
      !isRecord(line) ||
      !hasExactKeys(line, [
        'campaignIndex',
        'actionType',
        'tier',
        'quantity',
        'pricingSource',
        'unitPrice',
        'principal',
      ]) ||
      !Number.isInteger(line.campaignIndex) ||
      (line.campaignIndex as number) < 0 ||
      typeof line.actionType !== 'string' ||
      !PROMOTE_ACTIONS.has(line.actionType as PromoteAction) ||
      typeof line.tier !== 'string' ||
      !QUOTE_TIERS.has(line.tier) ||
      !Number.isInteger(line.quantity) ||
      (line.quantity as number) <= 0 ||
      (line.pricingSource !== 'PILOT' && line.pricingSource !== 'LEGACY') ||
      !isMoneyString(line.unitPrice) ||
      !isMoneyString(line.principal)
    ) {
      return false
    }
    return true
  })
}

function pluginPricingErrorCode(error: unknown): string {
  if (!(error instanceof GqlError)) return 'INTERNAL'
  if (error.httpStatus === 429) return 'RATE_LIMITED'
  const candidates = [
    ...(error.graphqlErrors ?? []).map((entry) => entry.extensions?.code),
    error.message,
  ]
  if (
    candidates.some((value) =>
      /PLUGIN_OPERATION_DENIED|PLUGIN_SECURITY_REQUIRED|ENGAGEMENT_PILOT_QUOTE_REQUIRED/.test(
        String(value),
      ),
    )
  ) {
    return 'PLUGIN_UPGRADE_REQUIRED'
  }
  for (const code of [
    'ENGAGEMENT_PILOT_QUOTE_EXPIRED',
    'ENGAGEMENT_PILOT_QUOTE_REVOKED',
    'ENGAGEMENT_PILOT_QUOTE_NOT_FOUND',
    'ENGAGEMENT_PILOT_QUOTE_MISMATCH',
    'ENGAGEMENT_PILOT_QUOTE_INVALID',
    'ENGAGEMENT_PILOT_QUOTE_UNAVAILABLE',
    'PAYMENT_PREVIEW_CHANGED',
  ]) {
    if (candidates.some((value) => String(value).includes(code))) return code
  }
  return error.httpStatus === 401 ? 'TOKEN_INVALID' : 'INTERNAL'
}

async function submitTask(campaignId: string): Promise<MsgResponse> {
  // —— Reserve ——
  try {
    await gql<ReserveSlotResult>(RESERVE_SLOT_MUTATION, { campaignId })
  } catch (e) {
    if (e instanceof GqlError) {
      const msg = e.message
      // 已经 reserve 过 → 跳过,直接 verify(幂等)
      if (!/Already participated/i.test(msg)) {
        return reserveError(msg, e.httpStatus)
      }
    } else {
      return {
        type: 'submit-result',
        ok: false,
        code: 'INTERNAL',
        message: String(e),
      }
    }
  }

  // —— Verify (1 retry) ——
  for (let i = 0; i < 2; i++) {
    try {
      const data = await gql<VerifyEngagementResult>(
        VERIFY_ENGAGEMENT_MUTATION,
        {
          campaignId,
        },
      )
      const reward = Number(data.verifyEngagement?.actualReward ?? 0)
      return { type: 'submit-result', ok: true, reward }
    } catch (e) {
      const isLast = i === 1
      if (isLast) {
        const msg = e instanceof Error ? e.message : String(e)
        const httpStatus = e instanceof GqlError ? e.httpStatus : undefined
        return verifyError(msg, httpStatus)
      }
      await sleep(VERIFY_RETRY_DELAY_MS)
    }
  }

  return {
    type: 'submit-result',
    ok: false,
    code: 'INTERNAL',
    message: 'unreachable',
  }
}

interface CodedError {
  code: SubmitErrorCode
  message: string
}

export function reserveErrorCode(msg: string, httpStatus?: number): CodedError {
  let code: SubmitErrorCode = 'RESERVE_FAILED'
  if (httpStatus === 401) code = 'TOKEN_INVALID'
  else if (/LIGHTHOUSE_SELECTED_REQUIRED/i.test(msg)) {
    return {
      code: 'LIGHTHOUSE_SELECTED_REQUIRED',
      message: '需灯塔严选资格',
    }
  } else if (/Slot full/i.test(msg)) code = 'SLOT_FULL'
  else if (/BotUserBlocked/i.test(msg)) code = 'BOT_BLOCKED'
  return { code, message: msg }
}

function verifyErrorCode(msg: string, httpStatus?: number): CodedError {
  let code: SubmitErrorCode = 'VERIFY_FAILED'
  if (httpStatus === 401) code = 'TOKEN_INVALID'
  else if (/CommentMissingKeyword/i.test(msg)) code = 'COMMENT_MISSING'
  else if (/WrongTwitterAccount/i.test(msg)) code = 'WRONG_X_ACCOUNT'
  else if (/TwitterApiNotReady/i.test(msg)) code = 'API_NOT_READY'
  else if (/ActionNotDetected|NotDetected/i.test(msg))
    code = 'ACTION_NOT_DETECTED'
  return { code, message: msg }
}

function reserveError(msg: string, httpStatus?: number): MsgResponse {
  const { code, message } = reserveErrorCode(msg, httpStatus)
  return { type: 'submit-result', ok: false, code, message }
}

function verifyError(msg: string, httpStatus?: number): MsgResponse {
  const { code, message } = verifyErrorCode(msg, httpStatus)
  return { type: 'submit-result', ok: false, code, message }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// ── dwell time recording (anti-cheat) ───────────────────────────────

/**
 * 上报推文详情页停留时长。不抛异常(失败仅 warn),不返回结果给 content
 * script — content 是 fire-and-forget。
 *
 * 未绑 token 的用户:gql 内部会抛 'No API token configured',这里 catch
 * 静默 — 等用户绑了 token 之后的 dwell 自然能上报。
 */
async function recordDwell(
  tweetId: string,
  durationMs: number,
  tweetUrl: string | null,
  authorHandle: string | null,
): Promise<void> {
  try {
    await gql(RECORD_TWEET_DWELL_MUTATION, {
      tweetId,
      durationMs,
      tweetUrl,
      authorHandle,
    })
  } catch (e) {
    console.warn('[lhdao] record dwell failed', e)
  }
}

/**
 * [shadow 捕获] 串行化闸门:doHandleEngagementCapture 是异步 read-modify-write
 * (读 capturedActions → 合并 → 写回),并发调用会互相覆盖内存累积。用一条
 * promise 链串起来消除竞态(shadow 非资金,串行代价可接受)。
 */
let captureChain: Promise<void> = Promise.resolve()

function rawCaptureKey(cap: {
  actionType: string
  tweetId?: string
  handle?: string
  commentText?: string
  resultTweetId?: string
  capturedAt: string
}): string {
  return [
    cap.actionType,
    cap.tweetId ?? '',
    cap.handle?.toLowerCase() ?? '',
    cap.commentText ?? '',
    cap.resultTweetId ?? '',
    cap.capturedAt,
  ].join('|')
}

function toRawCapturedAction(
  cap: CapturedAction,
  capturedAt: string,
): RawCapturedAction {
  return {
    actionType: cap.actionType,
    ...(cap.tweetId ? { tweetId: cap.tweetId } : {}),
    ...(cap.handle ? { handle: cap.handle.toLowerCase() } : {}),
    ...(cap.commentText ? { commentText: cap.commentText } : {}),
    ...(cap.resultTweetId ? { resultTweetId: cap.resultTweetId } : {}),
    capturedAt,
    expiresAt: Date.now() + RAW_CAPTURE_TTL_MS,
  }
}

async function getRawCapturedActions(): Promise<RawCapturedAction[]> {
  const now = Date.now()
  const raw = (await sessionStore.get('rawCapturedActions')) ?? []
  const alive = raw.filter((a) => a.expiresAt > now).slice(-MAX_RAW_CAPTURES)
  if (alive.length !== raw.length) {
    await sessionStore.set('rawCapturedActions', alive)
  }
  return alive
}

async function saveRawCapturedAction(
  cap: CapturedAction,
  capturedAt: string,
): Promise<RawCapturedAction> {
  const raw = toRawCapturedAction(cap, capturedAt)
  const pending = await getRawCapturedActions()
  const key = rawCaptureKey(raw)
  const next = pending.filter((a) => rawCaptureKey(a) !== key)
  next.push(raw)
  await sessionStore.set('rawCapturedActions', next.slice(-MAX_RAW_CAPTURES))
  return raw
}

async function removeRawCapturedAction(raw: RawCapturedAction): Promise<void> {
  const key = rawCaptureKey(raw)
  const pending = await getRawCapturedActions()
  await sessionStore.set(
    'rawCapturedActions',
    pending.filter((a) => rawCaptureKey(a) !== key),
  )
}

function queueRawCaptureReconcile(): void {
  captureChain = captureChain
    .then(() => reconcileRawCapturedActions())
    .catch(() => {})
}

async function reportMappedCaptures(
  mapped: ReturnType<typeof mapCaptureToCampaigns>,
  capturedAt: string,
  snapshot: {
    byTweet: Record<string, CampaignTaskCache[]>
    byAuthor: Record<string, CampaignTaskCache[]>
  },
): Promise<void> {
  if (mapped.length === 0) return

  dbg('bg 映射到', mapped.length, '个 campaign,开始上报')
  const acc = (await sessionStore.get('capturedActions')) ?? {}
  for (const m of mapped) {
    const next =
      m.actionType === 'FOLLOW' && m.handle
        ? {
            actionType: m.actionType,
            handle: m.handle.toLowerCase(),
            capturedAt,
          }
        : m.tweetId
          ? {
              actionType: m.actionType,
              tweetId: m.tweetId,
              // COMMENT/COMMENT_LIKE 持久化评论正文,供 verifyOnly 随签名提交
              ...(m.commentText ? { commentText: m.commentText } : {}),
              ...(m.resultTweetId ? { resultTweetId: m.resultTweetId } : {}),
              capturedAt,
            }
          : { actionType: m.actionType, capturedAt }
    const merged = mergeAction(acc[m.campaignId], next)
    acc[m.campaignId] = merged // session 保留 commentText,供 verifyOnly 随签名提交
    if (!isLighthouse3Endpoint(connectionEndpoint))
      await gql<ReportEngagementCaptureResult>(
        REPORT_ENGAGEMENT_CAPTURE_MUTATION,
        {
          input: {
            campaignId: m.campaignId,
            // 后端 CapturedActionInput 不接受每动作 commentText —— 剥掉,只发它认的
            // 字段;评论正文走下面顶层 input.commentText(否则 GraphQL 校验整条上报被拒,
            // 导致捕获没落库、验证提交 0 动作被拒)。
            actions: merged.map((a) => ({
              actionType: a.actionType,
              ...(a.tweetId ? { tweetId: a.tweetId } : {}),
              ...(a.handle ? { handle: a.handle } : {}),
              ...(a.resultTweetId ? { resultTweetId: a.resultTweetId } : {}),
              capturedAt: a.capturedAt,
            })),
            ...(m.commentText ? { commentText: m.commentText } : {}),
          },
        },
      )
    dbg(
      isLighthouse3Endpoint(connectionEndpoint)
        ? 'bg 捕获已缓存，等待验证提交'
        : 'bg 上报成功',
      m.campaignId,
      merged.map((x) => x.actionType),
    )
  }

  // 剪枝:只留仍在当前活跃任务集(byTweet + byAuthor)里的 campaign,防
  // capturedActions 无界增长(chrome.storage.session 跨 SW 重启不清)。
  const activeIds = new Set<string>()
  for (const tasks of Object.values(snapshot.byTweet)) {
    for (const t of tasks) activeIds.add(t.campaignId)
  }
  for (const tasks of Object.values(snapshot.byAuthor)) {
    for (const t of tasks) activeIds.add(t.campaignId)
  }
  const pruned: typeof acc = {}
  for (const id of Object.keys(acc)) {
    if (activeIds.has(id)) pruned[id] = acc[id]
  }
  await sessionStore.set('capturedActions', pruned)
}

async function reconcileRawCapturedActions(): Promise<void> {
  const token = await localStore.get('apiToken')
  if (!token) return

  const pending = await getRawCapturedActions()
  if (pending.length === 0) return

  const byTweet = (await sessionStore.get('tasksByTweetId')) ?? {}
  const byAuthor = (await sessionStore.get('tasksByAuthorHandle')) ?? {}
  const keep: RawCapturedAction[] = []
  let replayed = 0

  for (const raw of pending) {
    const mapped = mapCaptureToCampaigns(raw, { byTweet, byAuthor })
    if (mapped.length === 0) {
      keep.push(raw)
      continue
    }
    try {
      await reportMappedCaptures(mapped, raw.capturedAt, { byTweet, byAuthor })
      replayed += 1
    } catch (e) {
      console.warn('[lhdao] replay raw engagement capture failed', e)
      keep.push(raw)
    }
  }

  if (replayed > 0) {
    dbg('bg 重放原始捕获成功', replayed, '条')
  }
  await sessionStore.set('rawCapturedActions', keep.slice(-MAX_RAW_CAPTURES))
}

/**
 * [shadow 捕获] 把插件捕获到的一个互动动作映射到命中的 campaign 并上报后端。
 * 无 token → 静默(同 dwell);该 tweet 暂无匹配任务 → 先暂存原始动作并强制
 * sync,等 RESERVED campaign 进入快照后重放。多动作累积上报(session
 * capturedActions),避免后端 latest-wins 覆盖漏判。fire-and-forget,串行。
 */
function handleEngagementCapture(
  cap: CapturedAction,
  capturedAt: string,
): Promise<void> {
  captureChain = captureChain
    .then(() => doHandleEngagementCapture(cap, capturedAt))
    .catch(() => {})
  return captureChain
}

async function doHandleEngagementCapture(
  cap: CapturedAction,
  capturedAt: string,
): Promise<void> {
  try {
    dbg('bg 收到捕获', cap.actionType, cap.tweetId ?? cap.handle)
    const token = await localStore.get('apiToken')
    if (!token) {
      dbg('bg 丢弃:无 apiToken')
      return
    }
    const raw = await saveRawCapturedAction(cap, capturedAt)
    const byTweet = (await sessionStore.get('tasksByTweetId')) ?? {}
    const byAuthor = (await sessionStore.get('tasksByAuthorHandle')) ?? {}
    const mapped = mapCaptureToCampaigns(cap, { byTweet, byAuthor })
    if (mapped.length === 0) {
      dbg(
        'bg 暂存:无匹配任务(tweet 不在快照,或该任务动作类型与捕获不符),等待手动同步后重放。',
        'tweetId=',
        cap.tweetId,
        '快照该推任务=',
        cap.tweetId
          ? (byTweet[cap.tweetId] ?? []).map((t) => t.actionType)
          : '-',
      )
      return
    }
    await reportMappedCaptures(mapped, capturedAt, { byTweet, byAuthor })
    await removeRawCapturedAction(raw)
  } catch (e) {
    console.warn('[lhdao] report engagement capture failed', e)
  }
}

// ── reserve / verify split (两步抢单) ───────────────────────────────

/**
 * 只调 reserveEngagementSlot,占席位但不验证。让用户去 Twitter 真正做
 * 动作后再触发 verify。"Already participated" 视为成功(用户已经抢过)。
 */
async function reserveOnly(
  campaignId: string,
  confirmCascade?: boolean,
  confirmedCascadeTier?: string,
): Promise<MsgResponse> {
  const generation = syncGeneration
  const token = await localStore.get('apiToken')
  try {
    // timelineOnly 任务走插件专用签名预约口;普通任务维持旧 mutation
    // (旧口对 plugin token 403 是后端既有姿态,普通单预约仍在网页)。
    const byTweet = (await sessionStore.get('tasksByTweetId')) ?? {}
    const byAuthor = (await sessionStore.get('tasksByAuthorHandle')) ?? {}
    const cachedTask = [...Object.values(byTweet), ...Object.values(byAuthor)]
      .flat()
      .find((t) => t.campaignId === campaignId)
    const mutation = cachedTask?.timelineOnly
      ? RESERVE_TIMELINE_SLOT_MUTATION
      : RESERVE_SLOT_MUTATION
    const data = await gql<ReserveSlotResult & ReserveTimelineSlotResult>(
      mutation,
      {
        campaignId,
        confirmCascade: confirmCascade ?? null,
        ...(cachedTask?.timelineOnly
          ? { confirmedCascadeTier: confirmedCascadeTier ?? null }
          : {}),
      },
    )
    const r = data.reserveEngagementSlot ?? data.reserveTimelineEngagementSlot

    if (r?.reserved) {
      await updateCachedEngagement(
        campaignId,
        'reserve',
        token,
        generation,
      ).catch((error) =>
        console.warn('[lhdao] cache reservation failed', error),
      )
      return {
        type: 'reserve-result',
        ok: true,
        cooldownSeconds: r.cooldownSeconds ?? undefined,
      }
    }

    // —— reserved:false 的多种软失败情况,逐一辨认给 UI 友好文案 ——
    if (r?.cascadeWarning) {
      // 用户 tier 满了,后端建议级联到 effectiveTier 但需要前端再确认
      const w = r.cascadeWarning
      return {
        type: 'reserve-result',
        ok: false,
        code: 'RESERVE_FAILED',
        message: `可按 ${tierDisplay(w.effectiveTier)} 档领取，奖励 ${w.effectiveTierRewardLux} LUX，请确认。`,
        cascadeWarning: w,
      }
    }

    const cooldown = r?.cooldownSeconds ?? 0
    if (cooldown > 0) {
      // 批次未释放 / 曲线冷却中,backend 给了下次释放秒数
      const min = Math.floor(cooldown / 60)
      const sec = cooldown % 60
      const human = min > 0 ? `${min}m${sec}s` : `${sec}s`
      return {
        type: 'reserve-result',
        ok: false,
        code: 'SLOT_FULL',
        message: `席位未释放,${human} 后再试 (active=${r?.activeReservations ?? '?'}, released=${r?.releasedSeats ?? '?'})`,
      }
    }

    // 没 cooldown + 没 cascade + reserved:false 通常是:
    //   - 活动 expiresAt 过了
    //   - 完成名额已满 (completedCount >= totalSeats)
    //   - tier 不在 tierSeats 名单 (effectiveTier == null,且 cascade 也没了)
    return {
      type: 'reserve-result',
      ok: false,
      code: 'RESERVE_FAILED',
      message: 'Slot unavailable (expired / slots full / tier not eligible)',
    }
  } catch (e) {
    if (e instanceof GqlError) {
      if (/Already participated/i.test(e.message)) {
        return { type: 'reserve-result', ok: true } // 幂等成功
      }
      const { code, message } = reserveErrorCode(e.message, e.httpStatus)
      return { type: 'reserve-result', ok: false, code, message }
    }
    return {
      type: 'reserve-result',
      ok: false,
      code: 'INTERNAL',
      message: e instanceof Error ? e.message : String(e),
    }
  }
}

/**
 * [B3] 插件专用验证:mint 票据 → 组装捕获证明(actions + nonce + ts + HMAC 签名)
 * → submitEngagementProof。取代对 plugin token 403 的 verifyEngagement。
 *
 * 前提:用户已在**网页**预约该 campaign(mint 要求 RESERVED)且已去 Twitter 做动作。
 * 发奖仍在后端 worker(Phase3 Twitter 权威 / Phase4 插件权威),故 submit 只回
 * accepted/status,不返 reward —— UI 显"已提交,发放中",余额由 syncTasks 稍后刷新。
 */
const v3Verifications = new Map<string, Promise<MsgResponse>>()

async function verifyOnly(campaignId: string): Promise<MsgResponse> {
  if (!isLighthouse3Endpoint(connectionEndpoint))
    return verifyOnlyInner(campaignId)
  const key = `${await localStore.get('apiToken')}:${campaignId}`
  const existing = v3Verifications.get(key)
  if (existing) return existing
  const current = verifyOnlyInner(campaignId)
  v3Verifications.set(key, current)
  try {
    return await current
  } finally {
    if (v3Verifications.get(key) === current) v3Verifications.delete(key)
  }
}

async function verifyOnlyInner(campaignId: string): Promise<MsgResponse> {
  const generation = syncGeneration
  const token = await localStore.get('apiToken')
  try {
    if (
      isLighthouse3Endpoint(connectionEndpoint) &&
      (await resumeLighthouse3Proof(connectionEndpoint, campaignId))
    ) {
      await updateCachedEngagement(campaignId, 'verify', token, generation)
      return { type: 'verify-result', ok: true, reward: 0 }
    }
    // 验证前先尝试把短缓存里的原始捕获重放一次,避免"刚完成动作但
    // capturedActions 还没落 campaignId"时提交空 proof。
    queueRawCaptureReconcile()
    await captureChain

    // 1) mint 票据(要求已 RESERVED;返回 ticket + 一次性 macKey)
    const mint = await gql<MintEngagementTicketResult>(
      MINT_ENGAGEMENT_TICKET_MUTATION,
      { campaignId },
    )
    const { ticket, macKey } = mint.mintEngagementTicket

    // 2) 该 campaign 已捕获的动作(session 累积,来自 __lhcap)
    const capMap = (await sessionStore.get('capturedActions')) ?? {}
    const actions = (capMap[campaignId] ?? []).map((a) => ({
      actionType: a.actionType,
      tweetId: a.tweetId,
      handle: a.handle, // FOLLOW 被关注 handle,后端 recordCapture + canonical 需要
      resultTweetId: a.resultTweetId,
      capturedAt: a.capturedAt,
    }))
    if (actions.length === 0) {
      return {
        type: 'verify-result',
        ok: false,
        code: 'ACTION_NOT_DETECTED',
        message:
          '插件还没有检测到你的动作。请确认 X 页面已完成点赞/转发/评论/关注,等待几秒或点击插件刷新后再验证。',
      }
    }
    // 评论正文:取本 campaign 捕获里第一个带 commentText 的动作。随签名提交,后端
    // 插件权威路径落库 / auto-title 才拿得到(否则发奖后评论正文丢失)。commentText
    // 也进 canonical(sha256),故两端必须一致带上。
    const commentText = (capMap[campaignId] ?? []).find(
      (a) => a.commentText,
    )?.commentText

    // 3) 组装证明 + 签名(canonical 与后端逐字节一致)
    const ts = Math.floor(Date.now() / 1000)
    const nonce = randomProofNonce()
    const canonical = await buildProofCanonical({
      campaignId,
      ts,
      nonce,
      actions: actions.map((a) => ({
        actionType: a.actionType,
        tweetId: a.tweetId ?? null,
        handle: a.handle ?? null,
        resultTweetId: a.resultTweetId ?? null,
      })),
      commentText,
    })
    const sig = await hmacSignProof(macKey, canonical)

    // 4) 提交证明(commentText 随签名一并提交,后端 recordCapture 落库供权威路径读)
    const res = await gql<SubmitEngagementProofResult>(
      SUBMIT_ENGAGEMENT_PROOF_MUTATION,
      {
        input: {
          campaignId,
          ticket,
          sig,
          nonce,
          ts,
          actions,
          ...(commentText ? { commentText } : {}),
        },
      },
    )
    const r = res.submitEngagementProof
    if (r.accepted) {
      await updateCachedEngagement(
        campaignId,
        'verify',
        token,
        generation,
      ).catch((error) =>
        console.warn('[lhdao] cache verification failed', error),
      )
      // reward 异步发放,submit 不返金额 → reward:0,UI 回退显示预期奖励/发放中。
      return { type: 'verify-result', ok: true, reward: 0 }
    }
    const { code, message } = verifyErrorCode(
      r.reason ?? r.status ?? 'VERIFY_FAILED',
      undefined,
    )
    return { type: 'verify-result', ok: false, code, message }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const httpStatus = e instanceof GqlError ? e.httpStatus : undefined
    const { code, message } = verifyErrorCode(msg, httpStatus)
    return { type: 'verify-result', ok: false, code, message }
  }
}

/**
 * [B3] 去任务广场:优先复用已开的本站标签页,避免每次验证堆新标签。
 *   - 已在 /campaigns → 只聚焦(不 reload)
 *   - 有本站其它页 → 复用该标签,聚焦并导航到 /campaigns
 *   - 都没有 → 新建标签
 * 任何查询/聚焦失败一律兜底为直接新建。查标签 URL 依赖 WEB_ENDPOINT 的
 * host_permission(见 wxt.config)。
 */
async function openTaskHall(): Promise<void> {
  const origin = new URL(WEB_ENDPOINT).origin
  const v3 = isLighthouse3Endpoint(connectionEndpoint)
  const url = `${WEB_ENDPOINT}/${v3 ? 'marketplace' : 'campaigns'}`
  try {
    const tabs = await chrome.tabs.query({ url: `${origin}/*` })
    const onHall = tabs.find(
      (t) =>
        t.id != null && (v3 ? t.url === url : (t.url ?? '').startsWith(url)),
    )
    // New and legacy sites share an origin; never navigate another page's form.
    const target = onHall ?? (v3 ? undefined : tabs.find((t) => t.id != null))
    if (target?.id != null) {
      await chrome.tabs.update(
        target.id,
        onHall ? { active: true } : { active: true, url },
      )
      if (target.windowId != null) {
        await chrome.windows.update(target.windowId, { focused: true })
      }
      return
    }
  } catch {
    // 查询/聚焦失败 → 落到新建
  }
  try {
    await chrome.tabs.create({ url, active: true })
  } catch {
    // ignore — 开标签失败不影响主流程
  }
}

/** 跳该 campaign 详情页(任务观察界面)。复用 openTaskHall 的「复用已开标签」逻辑。 */
async function openCampaignDetail(campaignId: string): Promise<void> {
  const origin = new URL(WEB_ENDPOINT).origin
  const v3 = isLighthouse3Endpoint(connectionEndpoint)
  const url = `${WEB_ENDPOINT}/${v3 ? 'tasks/received' : 'campaigns'}/${encodeURIComponent(campaignId)}`
  try {
    const tabs = await chrome.tabs.query({ url: `${origin}/*` })
    const onDetail = tabs.find(
      (t) =>
        t.id != null && (v3 ? t.url === url : (t.url ?? '').startsWith(url)),
    )
    // Preserve unrelated tabs and unsaved forms on the shared beta origin.
    const target = onDetail ?? (v3 ? undefined : tabs.find((t) => t.id != null))
    if (target?.id != null) {
      await chrome.tabs.update(
        target.id,
        onDetail ? { active: true } : { active: true, url },
      )
      if (target.windowId != null) {
        await chrome.windows.update(target.windowId, { focused: true })
      }
      return
    }
  } catch {
    // 查询/聚焦失败 → 落到新建
  }
  try {
    await chrome.tabs.create({ url, active: true })
  } catch {
    // ignore
  }
}

// ════════════════════════════════════════════════════════════════════════
// Extension Pairing (一键登录) state machine
// ════════════════════════════════════════════════════════════════════════
//
// Module-level mutable state — SW 重启会丢失,但 60s 内 polling 期间 fetch
// 活动让 SW 保活,实际不会发生。如果发生,用户重新点登录即可。
//
// Flow:
//   idle  ─start-pairing→  waiting ─poll READY→  success → (5s)→ idle
//                          waiting ─poll EXPIRED / 60s→ timeout
//                          waiting ─cancel→        cancelled
//                          any  ─exception→        error

let completedPair: string | undefined
let pairingState: PairingState = { kind: 'idle' }
let pollTimer: ReturnType<typeof setInterval> | null = null
let timeoutTimer: ReturnType<typeof setTimeout> | null = null
let resetTimer: ReturnType<typeof setTimeout> | null = null
let pairingTabId: number | null = null

const PAIRING_POLL_INTERVAL_MS = 2000
const PAIRING_TIMEOUT_MS = 60_000
const PAIRING_RESET_DELAY_MS = 5000

/**
 * 32-char hex code,~128 bit 熵 — 跟后端 ExtensionPairingService.CODE_REGEX
 * 一致。碰撞概率天文级低,3 次重试已经远超必要。
 */
function generatePairingCode(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 更新 state + 广播给所有 extension views(popup / options)。
 * popup 没开时 sendMessage 会 reject,silent 忽略。
 */
function setPairingState(next: PairingState): void {
  pairingState = next
  chrome.runtime
    .sendMessage({ type: 'pairing-status', state: next })
    .catch(() => {
      // popup / options 没打开是常态,no-op
    })
}

function clearPairingTimers(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (timeoutTimer !== null) {
    clearTimeout(timeoutTimer)
    timeoutTimer = null
  }
}

async function closePairingTab(): Promise<void> {
  if (pairingTabId === null) return
  const id = pairingTabId
  pairingTabId = null
  try {
    await chrome.tabs.remove(id)
  } catch {
    // tab 可能已被用户关掉,no-op
  }
}

/** 5s 后回 idle 让 UI 重置成"再来一次"状态 */
function scheduleReset(): void {
  if (resetTimer !== null) clearTimeout(resetTimer)
  resetTimer = setTimeout(() => {
    resetTimer = null
    if (
      pairingState.kind === 'success' ||
      pairingState.kind === 'timeout' ||
      pairingState.kind === 'cancelled' ||
      pairingState.kind === 'error'
    ) {
      setPairingState({ kind: 'idle' })
    }
  }, PAIRING_RESET_DELAY_MS)
}

async function startPairing(
  inline = false,
): Promise<{ ok: true; code: string } | { ok: false; reason: string }> {
  // 先清旧的(用户连点两次 / 上次没走完)
  if (pairingState.kind === 'waiting') {
    clearPairingTimers()
    await closePairingTab()
  }

  // 注册 code,极小概率冲突重试 3 次
  const identity = await getOrCreateDeviceIdentity()
  let code = ''
  let createOk = false
  for (let i = 0; i < 3; i++) {
    code = generatePairingCode()
    try {
      await gql<CreateExtensionPairingResult, CreateExtensionPairingVars>(
        CREATE_EXTENSION_PAIRING_MUTATION,
        {
          code,
          deviceId: identity.deviceId,
          publicKeyJwk: identity.publicKeyJwk,
        },
        { anonymous: true },
      )
      createOk = true
      break
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/already in use/i.test(msg)) continue
      // 网络 / 其他错误 — 不重试,直接报
      const reason = msg
      setPairingState({ kind: 'error', reason })
      scheduleReset()
      return { ok: false, reason }
    }
  }
  if (!createOk) {
    const reason = 'Could not allocate pairing slot (3 collisions)'
    setPairingState({ kind: 'error', reason })
    scheduleReset()
    return { ok: false, reason }
  }

  // 开主站 connect 页
  const url = pairingPage(
    WEB_ENDPOINT,
    code,
    isLighthouse3Endpoint(connectionEndpoint),
  )
  try {
    if (!inline) {
      const tab = await chrome.tabs.create({ url, active: true })
      pairingTabId = tab.id ?? null
    }
  } catch (e) {
    const reason = `Failed to open authorization page: ${(e as Error).message}`
    setPairingState({ kind: 'error', reason })
    scheduleReset()
    return { ok: false, reason }
  }

  // state → waiting,启动 polling + 60s 超时
  setPairingState({ kind: 'waiting', code, startedAt: Date.now() })
  pollTimer = setInterval(() => {
    void pollPairingOnce(code)
  }, PAIRING_POLL_INTERVAL_MS)
  timeoutTimer = setTimeout(() => {
    void onPairingTimeout()
  }, PAIRING_TIMEOUT_MS)

  return { ok: true, code }
}

async function pollPairingOnce(code: string): Promise<void> {
  // 状态已变(取消 / 超时 / 完成),不再 poll
  if (pairingState.kind !== 'waiting' || pairingState.code !== code) return

  try {
    const r = await gql<PollExtensionPairingResult>(
      POLL_EXTENSION_PAIRING_QUERY,
      { code },
      { anonymous: true },
    )
    const { status, token } = r.pollExtensionPairing

    if (status === 'READY' && token) {
      clearPairingTimers()
      if (pairingState.kind !== 'waiting' || pairingState.code !== code) return
      await localStore.set('apiToken', token)
      completedPair = code
      await closePairingTab()
      setPairingState({ kind: 'success' })
      scheduleReset()
      // 用户可在插件弹窗手动同步任务。
      return
    }
    if (status === 'EXPIRED') {
      clearPairingTimers()
      await closePairingTab()
      setPairingState({ kind: 'timeout' })
      scheduleReset()
      return
    }
    // PENDING:继续下次 tick
  } catch (e) {
    // 网络偶发抖动不打断 polling — 等下次 tick 重试
    console.warn('[lhdao] poll pairing transient fail:', e)
  }
}

async function onPairingTimeout(): Promise<void> {
  if (pairingState.kind !== 'waiting') return
  clearPairingTimers()
  await closePairingTab()
  setPairingState({ kind: 'timeout' })
  scheduleReset()
}

async function cancelPairing(): Promise<void> {
  if (pairingState.kind !== 'waiting') return
  clearPairingTimers()
  await closePairingTab()
  setPairingState({ kind: 'cancelled' })
  scheduleReset()
}

// ════════════════════════════════════════════════════════════════════════
// Lighthouse member lookup cache(灯塔成员识别)
// ════════════════════════════════════════════════════════════════════════
//
// Content script 频繁批查"这些 X handle 是不是灯塔成员"。简单的 in-memory
// cache + 5min TTL 已经够:
//   - 同一个用户 timeline 滚动通常重复出现同样的 author handle
//   - SW 在 idle 时被 GC,cache 丢失也无所谓(下次重查即可)
//   - 不需要持久化(成员状态变化频率远高于 5min,持久化反而 stale)
//
// cache entry 同时记录 hit / miss — miss 也缓存,避免对 known-non-member
// 反复打后端。

interface MemberCacheEntry {
  cachedAt: number
  /** null = 非成员 / undefined = 未查 */
  info: LighthouseMember | null
}

const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000
const MEMBER_QUERY_BATCH_SIZE = 50

const memberCache = new Map<string, MemberCacheEntry>()

/**
 * 批查 Twitter handle → LighthouseMember 映射。
 *
 *   1. 输入 lowercase + dedupe
 *   2. 先 cache lookup,过期 / 不存在的入 missing
 *   3. missing chunk 成 ≤50 一批,调 lighthouseMembers query
 *   4. 合并所有结果,refresh cache(hit 和 miss 都记)
 *   5. 返回:**只含成员**的 map
 *
 * 任何一批查询失败 → 那一批 handles 留作未知(不缓存 miss,下次重试),
 * 已有的 cached hits 仍正常返回。
 */
async function checkLighthouseMembers(
  handles: string[],
): Promise<Record<string, LighthouseMember>> {
  if (!handles || handles.length === 0) return {}

  // 没 token 时跳过(成员识别需要鉴权 query,虽然 @AllowPluginToken 也允许)
  const token = await localStore.get('apiToken')
  if (!token) return {}

  // 标准化 + 去重
  const normalized = Array.from(
    new Set(
      handles
        .filter((h): h is string => typeof h === 'string')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h.length > 0 && h.length <= 40),
    ),
  )
  if (normalized.length === 0) return {}

  const now = Date.now()
  const result: Record<string, LighthouseMember> = {}
  const missing: string[] = []

  // Cache lookup
  for (const h of normalized) {
    const cached = memberCache.get(h)
    if (cached && now - cached.cachedAt < MEMBER_CACHE_TTL_MS) {
      if (cached.info) result[h] = cached.info
      // null = cached non-member,跳过
    } else {
      missing.push(h)
    }
  }

  // 全部命中 cache
  if (missing.length === 0) return result

  // chunk + query
  for (let i = 0; i < missing.length; i += MEMBER_QUERY_BATCH_SIZE) {
    const batch = missing.slice(i, i + MEMBER_QUERY_BATCH_SIZE)
    try {
      const r = await gql<LighthouseMembersResult, { handles: string[] }>(
        LIGHTHOUSE_MEMBERS_QUERY,
        { handles: batch },
      )
      const hits = new Set(
        r.lighthouseMembers.map((m) => m.twitterHandle.toLowerCase()),
      )
      // 命中的写 cache + result
      for (const m of r.lighthouseMembers) {
        const key = m.twitterHandle.toLowerCase()
        memberCache.set(key, { cachedAt: now, info: m })
        result[key] = m
      }
      // 这一批没命中的也写 cache (info=null),避免反复查
      for (const h of batch) {
        if (!hits.has(h)) {
          memberCache.set(h, { cachedAt: now, info: null })
        }
      }
    } catch (e) {
      // 单批失败不打断其他批次,只是这些 handle 这次不入 cache,下次重试
      console.warn(
        '[lhdao] lighthouseMembers batch failed:',
        (e as Error).message,
      )
    }
  }

  // cache 太大时简单截断(运行很久后保护内存,不是性能瓶颈)
  if (memberCache.size > 5000) {
    const entries = Array.from(memberCache.entries())
    entries.sort((a, b) => a[1].cachedAt - b[1].cachedAt)
    for (let i = 0; i < 2500; i++) {
      memberCache.delete(entries[i][0])
    }
  }

  return result
}

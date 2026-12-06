import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing'
import * as messaging from '@/lib/messaging'
import type { CampaignTaskCache } from '@/lib/storage'
import type { MsgResponse } from '@/types/messages'
import { MetadataBadge } from '../../chip/MetadataBadge'
import { CurrentTaskSection } from '../CurrentTaskSection'

const profile = vi.hoisted(() => ({
  endpoint: 'https://service.lhdao.top/graphql',
}))
vi.mock('@/lib/env', () => ({
  get API_ENDPOINT() {
    return profile.endpoint
  },
}))

let container: HTMLDivElement
let root: Root
let rows: CampaignTaskCache[]
let accountChanged: (
  changes: Record<string, chrome.storage.StorageChange>,
  area: 'local' | 'session' | 'sync' | 'managed',
) => void
let updated: (message: unknown) => void
beforeEach(() => {
  fakeBrowser.reset()
  profile.endpoint = 'https://service.lhdao.top/graphql'
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.history.replaceState({}, '', '/user/status/123456')
  rows = [
    {
      campaignId: 'a',
      tweetId: '123456',
      actionType: 'COMMENT',
      expectedReward: 1,
      authorName: '作者',
      reserved: true,
      commentGuide: `${'完整原文'.repeat(30)}\n第二行`,
      commentGuideStatus: 'ready',
      commentKeyword: '旧关键词',
    },
  ]
  vi.spyOn(chrome.storage.onChanged, 'addListener').mockImplementation(
    (listener) => {
      accountChanged = listener
    },
  )
  vi.spyOn(chrome.storage.onChanged, 'removeListener').mockImplementation(
    () => {},
  )
  vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation(
    (listener) => {
      updated = listener as typeof updated
    },
  )
  vi.spyOn(chrome.runtime.onMessage, 'removeListener').mockImplementation(
    () => {},
  )
  vi.spyOn(messaging, 'sendMessage').mockImplementation(async (req) => {
    if (
      req.type === 'get-tasks-snapshot' ||
      req.type === 'get-current-task-snapshot'
    )
      return {
        type: 'tasks-snapshot',
        byTweet: { '123456': rows },
        byAuthor: {},
        ready: true,
      }
    if (req.type === 'get-captured-actions')
      return { type: 'captured-actions', actions: [] }
    return { type: 'ack' }
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const render = async () => act(async () => root.render(<CurrentTaskSection />))

describe('current-task comment guide', () => {
  it('loads a newly reserved comment when the initial session snapshot is empty', async () => {
    const reserved = rows
    rows = []
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-current-task-snapshot')
        return {
          type: 'tasks-snapshot',
          byTweet: { '123456': reserved },
          byAuthor: {},
          ready: true,
        }
      return previous(req)
    })

    await render()

    expect(container.querySelector('.lh-cur-card')).not.toBeNull()
    expect(container.querySelector('.lh-cur-todo')?.textContent).toContain(
      '评论',
    )
    expect(messaging.sendMessage).toHaveBeenCalledWith({
      type: 'get-current-task-snapshot',
      tweetId: '123456',
    })
    expect(messaging.sendMessage).not.toHaveBeenCalledWith({
      type: 'force-sync',
    })
  })

  it.each([
    'LIKE',
    'COMMENT',
  ] as const)('automatically recovers a missing %s reservation after one retry', async (actionType) => {
    vi.useFakeTimers()
    window.history.replaceState(
      {},
      '',
      '/user/status/123456#lhdaoTask=123456%3Aa',
    )
    const target = { ...rows[0], actionType }
    rows = [{ ...target, campaignId: 'another' }]
    await render()
    expect(container.querySelector('.lh-cur-todo')).toBeNull()
    await act(async () => updated({ type: 'tasks-updated' }))
    rows = [target]
    await act(async () => vi.advanceTimersByTimeAsync(6000))
    expect(container.querySelector('.lh-cur-todo')?.textContent).toContain(
      actionType === 'LIKE' ? '点赞' : '评论',
    )
    await act(async () => vi.advanceTimersByTimeAsync(60000))
    expect(
      vi
        .mocked(messaging.sendMessage)
        .mock.calls.filter(([req]) => req.type === 'get-current-task-snapshot'),
    ).toHaveLength(2)
  })

  it('offers a manual retry after two misses and accepts only the requested reservation', async () => {
    vi.useFakeTimers()
    window.history.replaceState(
      {},
      '',
      '/user/status/123456#lhdaoTask=123456%3Aa',
    )
    const target = rows[0]
    rows = [{ ...target, reserved: false, timelineOnly: true }]
    vi.mocked(messaging.sendMessage).mockRejectedValueOnce(new Error('offline'))
    await render()
    await act(async () => vi.advanceTimersByTimeAsync(6000))
    expect(container.textContent).toContain('未同步到已接任务')
    await act(async () => updated({ type: 'tasks-updated' }))
    await act(async () => vi.advanceTimersByTimeAsync(60000))
    expect(
      vi
        .mocked(messaging.sendMessage)
        .mock.calls.filter(([req]) => req.type === 'get-current-task-snapshot'),
    ).toHaveLength(2)
    rows = [target]
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(container.textContent).toContain('完整原文')
  })

  it('refreshes once on detail entry and only reads cache after background updates', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const reserved = rows
    rows = []
    await render()
    const reads = () =>
      vi
        .mocked(messaging.sendMessage)
        .mock.calls.filter(
          ([message]) =>
            message.type === 'get-tasks-snapshot' ||
            message.type === 'get-current-task-snapshot',
        )
    expect(reads()).toEqual([
      [{ type: 'get-current-task-snapshot', tweetId: '123456' }],
    ])
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      window.dispatchEvent(new Event('pageshow'))
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(messaging.sendMessage).not.toHaveBeenCalledWith({
      type: 'force-sync',
    })
    expect(reads()).toHaveLength(1)
    rows = reserved
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.textContent).toContain('完整原文')
    expect(reads()).toEqual([
      [{ type: 'get-current-task-snapshot', tweetId: '123456' }],
      [{ type: 'get-tasks-snapshot' }],
    ])
  })

  it('keeps successful verification without automatically syncing tasks', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows[0].actionType = 'LIKE'
    const rewarded = vi.fn()
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return { type: 'captured-actions', actions: ['LIKE'] }
      if (req.type === 'verify-task')
        return { type: 'verify-result', ok: true, reward: 0 }
      return previous(req)
    })
    await act(async () =>
      root.render(<CurrentTaskSection onRewarded={rewarded} />),
    )
    await act(async () => vi.advanceTimersByTime(10_000))
    vi.mocked(messaging.sendMessage).mockClear()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(rewarded).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('奖励发放中')
    expect(messaging.sendMessage).not.toHaveBeenCalledWith({
      type: 'force-sync',
    })
  })

  it('shows beta submission as awaiting verification rather than completed payment', async () => {
    profile.endpoint = 'https://app.lhdaobeta.top/lighthouse3.0/api/v3'
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows[0].actionType = 'LIKE'
    const rewarded = vi.fn()
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return { type: 'captured-actions', actions: ['LIKE'] }
      if (req.type === 'verify-task')
        return { type: 'verify-result', ok: true, reward: 0 }
      return previous(req)
    })
    await act(async () =>
      root.render(<CurrentTaskSection onRewarded={rewarded} />),
    )
    await act(async () => vi.advanceTimersByTime(10_000))
    vi.mocked(messaging.sendMessage).mockClear()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(rewarded).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('验证已提交 · 等待核验')
    expect(container.textContent).not.toContain('奖励发放中')
    expect(container.querySelector('.lh-cur-done-big')?.textContent).toBe(
      '已提交',
    )
    expect(messaging.sendMessage).not.toHaveBeenCalledWith({
      type: 'force-sync',
    })
  })

  it('keeps the success card when the accepted task leaves cache before verify returns', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows[0].actionType = 'LIKE'
    let complete!: (response: MsgResponse) => void
    const rewarded = vi.fn()
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return { type: 'captured-actions', actions: ['LIKE'] }
      if (req.type === 'verify-task')
        return new Promise((resolve) => {
          complete = resolve
        })
      return previous(req)
    })
    await act(async () =>
      root.render(<CurrentTaskSection onRewarded={rewarded} />),
    )
    await act(async () => vi.advanceTimersByTime(10_000))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    rows = []
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.querySelector('.lh-cur-card')).not.toBeNull()
    await act(async () =>
      complete({ type: 'verify-result', ok: true, reward: 0 }),
    )
    expect(rewarded).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('奖励发放中')
  })

  it('keeps B verification card when A finishes after switching accounts', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows[0].actionType = 'LIKE'
    const complete = new Map<string, (response: MsgResponse) => void>()
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return { type: 'captured-actions', actions: ['LIKE'] }
      if (req.type === 'verify-task')
        return new Promise((resolve) => {
          complete.set(req.campaignId, resolve)
        })
      return previous(req)
    })
    await render()
    await act(async () => vi.advanceTimersByTime(10_000))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(complete.has('a')).toBe(true)

    rows = [{ ...rows[0], campaignId: 'b' }]
    await act(async () =>
      accountChanged({ apiToken: { oldValue: 'A', newValue: 'B' } }, 'local'),
    )
    await act(async () => vi.advanceTimersByTime(10_000))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(complete.has('b')).toBe(true)

    await act(async () =>
      complete.get('a')!({ type: 'verify-result', ok: true, reward: 0 }),
    )
    rows = []
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.querySelector('.lh-cur-card')).not.toBeNull()
  })

  it('shows the reserved comment instead of a higher reward unreserved like', async () => {
    rows = [
      {
        ...rows[0],
        campaignId: 'like',
        actionType: 'LIKE',
        expectedReward: 3,
        reserved: false,
      },
      { ...rows[0], campaignId: 'comment', expectedReward: 1, reserved: true },
    ]
    await render()
    expect(container.textContent).toContain('评论')
    expect(container.textContent).not.toContain('点赞')
  })

  it('does not offer verification for an unreserved campaign', async () => {
    rows = [{ ...rows[0], actionType: 'LIKE', reserved: false }]
    await render()
    expect(container.textContent).not.toContain('验证发奖')
    expect(container.querySelector('.lh-cur-btn')).toBeNull()
  })

  it('removes the verification card when its reservation disappears', async () => {
    await render()
    expect(container.querySelector('.lh-cur-card')).not.toBeNull()
    rows = [{ ...rows[0], reserved: false }]
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.querySelector('.lh-cur-card')).toBeNull()
  })

  it('lets the user choose between two reserved campaigns on one tweet', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows = [
      { ...rows[0], campaignId: 'comment', expectedReward: 3 },
      {
        ...rows[0],
        campaignId: 'like',
        actionType: 'LIKE',
        expectedReward: 1,
        commentGuide: null,
      },
    ]
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return {
          type: 'captured-actions',
          actions: req.campaignId === 'like' ? ['LIKE'] : [],
        }
      return previous(req)
    })
    await render()
    const like = container.querySelector<HTMLButtonElement>(
      '[data-campaign-id="like"]',
    )
    expect(like).not.toBeNull()
    await act(async () => like!.click())
    expect(like!.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.lh-cur-todo')?.textContent).toContain(
      '点赞',
    )
    expect(container.querySelector('.lh-cur-todo')?.textContent).not.toContain(
      '评论',
    )
    await act(async () => vi.advanceTimersByTime(10_000))
    const verify = container.querySelector<HTMLButtonElement>('.lh-cur-btn')!
    expect(verify.disabled).toBe(false)
    await act(async () => verify.click())
    expect(messaging.sendMessage).toHaveBeenCalledWith({
      type: 'verify-task',
      campaignId: 'like',
    })
  })

  it('shows an invalid reservation without automatically syncing', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    rows[0].actionType = 'LIKE'
    const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
      if (req.type === 'get-captured-actions')
        return { type: 'captured-actions', actions: ['LIKE'] }
      if (req.type === 'verify-task')
        return {
          type: 'verify-result',
          ok: false,
          code: 'VERIFY_FAILED',
          message: 'NO_ACTIVE_RESERVATION: 没有有效预约',
        }
      return previous(req)
    })
    await render()
    await act(async () => vi.advanceTimersByTime(10_000))
    vi.mocked(messaging.sendMessage).mockClear()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.lh-cur-btn')!.click(),
    )
    expect(container.textContent).toContain('请在任务广场重新领取')
    expect(container.textContent).not.toContain('NO_ACTIVE_RESERVATION')
    expect(messaging.sendMessage).not.toHaveBeenCalledWith({
      type: 'force-sync',
    })
  })

  it('shows claim-time identity only for an explicit true snapshot', async () => {
    rows[0].lighthouseSelectedAtClaim = true
    await render()
    expect(container.textContent).toContain('接单时严选')
    for (const snapshot of [false, null, undefined]) {
      rows[0].lighthouseSelectedAtClaim = snapshot
      await act(async () => updated({ type: 'tasks-updated' }))
      expect(container.textContent).not.toContain('接单时严选')
    }
  })
  it('shows the full original between the title and actions without keyword requirements', async () => {
    await render()
    const guide = container.querySelector('.lh-cur-guide-text')
    expect(guide?.textContent).toBe(rows[0].commentGuide)
    const text = container.textContent ?? ''
    expect(text.indexOf('作者')).toBeLessThan(
      text.indexOf('买家希望的评论方向'),
    )
    expect(text.indexOf('买家希望的评论方向')).toBeLessThan(
      text.indexOf('要完成'),
    )
    expect(text).not.toContain('旧关键词')
  })
  it('hides known null but distinguishes unknown and failed cached reads', async () => {
    rows[0].commentGuide = null
    await render()
    expect(container.textContent).not.toContain('买家希望的评论方向')
    rows[0].commentGuide = undefined
    rows[0].commentGuideStatus = 'unavailable'
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.textContent).toContain('评论方向暂时无法加载')
    rows[0].commentGuide = '缓存方向'
    rows[0].commentGuideStatus = 'stale'
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.textContent).toContain('缓存方向')
    expect(container.textContent).toContain('更新失败')
  })
  it('stays closed after task updates until a different tweet is opened', async () => {
    await render()
    const close = container.querySelector<HTMLButtonElement>(
      '[aria-label="关闭任务面板"]',
    )
    expect(close).not.toBeNull()
    await act(async () => close!.click())
    expect(container.textContent).toBe('')
    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.textContent).toBe('')
  })
  it('stays hidden when first synchronization fails without a task', async () => {
    vi.mocked(messaging.sendMessage).mockImplementation(async (req) =>
      req.type === 'get-tasks-snapshot' ||
      req.type === 'get-current-task-snapshot'
        ? {
            type: 'tasks-snapshot',
            byTweet: {},
            byAuthor: {},
            ready: false,
            syncFailed: true,
          }
        : { type: 'ack' },
    )
    await render()
    expect(container.textContent).toBe('')
  })

  for (const change of ['account', 'route'] as const) {
    it(`ignores verification completion after ${change} changes`, async () => {
      vi.useFakeTimers()
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      rows[0].actionType = 'LIKE'
      let complete!: (response: MsgResponse) => void
      const rewarded = vi.fn()
      const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
      vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
        if (req.type === 'get-captured-actions')
          return { type: 'captured-actions', actions: ['LIKE'] }
        if (req.type === 'verify-task')
          return new Promise((resolve) => {
            complete = resolve
          })
        return previous(req)
      })
      await act(async () =>
        root.render(<CurrentTaskSection onRewarded={rewarded} />),
      )
      await act(async () => vi.advanceTimersByTime(10_000))
      const verify = container.querySelector<HTMLButtonElement>('.lh-cur-btn')!
      expect(verify.disabled).toBe(false)
      await act(async () => verify.click())
      expect(complete).toBeTypeOf('function')
      if (change === 'account') {
        rows = [{ ...rows[0], campaignId: 'new-account-task' }]
        await act(async () =>
          accountChanged(
            { apiToken: { oldValue: 'A', newValue: 'B' } },
            'local',
          ),
        )
      } else {
        window.history.replaceState({}, '', '/user/status/654321')
        await act(async () => vi.advanceTimersByTime(500))
      }
      await act(async () =>
        complete({ type: 'verify-result', ok: true, reward: 0 }),
      )
      await act(async () => vi.advanceTimersByTime(3000))
      expect(rewarded).not.toHaveBeenCalled()
      expect(messaging.sendMessage).not.toHaveBeenCalledWith({
        type: 'open-task-hall',
      })
      expect(container.textContent).not.toContain('奖励发放中')
    })
  }

  it('stays hidden for an invalid snapshot without a known task', async () => {
    vi.mocked(messaging.sendMessage).mockResolvedValue({ type: 'ack' })
    await render()
    expect(container.textContent).toBe('')
    expect(container.textContent).not.toContain('重试加载')
  })

  it('stays hidden without a matching cached task', async () => {
    vi.useFakeTimers()
    rows = []

    await render()
    await act(async () => vi.advanceTimersByTimeAsync(15_000))

    expect(container.textContent).toBe('')
    expect(container.textContent).not.toContain('重新同步')

    await act(async () => updated({ type: 'tasks-updated' }))
    expect(container.textContent).toBe('')
  })

  it('clears content on account change and rejects the previous snapshot response', async () => {
    await render()
    let resolveOld!: (response: MsgResponse) => void
    vi.mocked(messaging.sendMessage).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        }),
    )
    await act(async () => updated({ type: 'tasks-updated' }))
    const oldRows = rows
    rows = []
    expect(accountChanged).toBeTypeOf('function')
    await act(async () =>
      accountChanged({ apiToken: { oldValue: 'A', newValue: 'B' } }, 'local'),
    )
    expect(container.textContent).not.toContain('完整原文')
    await act(async () =>
      resolveOld({
        type: 'tasks-snapshot',
        byTweet: { '123456': oldRows },
        byAuthor: {},
        ready: true,
      }),
    )
    expect(container.textContent).not.toContain('完整原文')
  })
  for (const requestType of ['get-tasks-snapshot'] as const) {
    it(`${requestType} failure without a cache stays hidden`, async () => {
      const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
      rows = []
      vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
        if (req.type === requestType) throw new Error('RPC disconnected')
        return previous(req)
      })
      await render()
      await act(async () => updated({ type: 'tasks-updated' }))
      expect(container.textContent).toBe('')
    })

    it(`${requestType} failure retains a cached guide and marks update failure`, async () => {
      await render()
      const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
      vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
        if (req.type === requestType) throw new Error('RPC disconnected')
        return previous(req)
      })
      await act(async () => updated({ type: 'tasks-updated' }))
      expect(container.textContent).toContain('完整原文')
      expect(container.textContent).toContain('更新失败')
    })
  }

  for (const hasCache of [true, false]) {
    it(`clears an RPC failure after successful background sync (cache: ${hasCache})`, async () => {
      const recoveredRows = rows
      if (!hasCache) rows = []
      await render()
      const previous = vi.mocked(messaging.sendMessage).getMockImplementation()!
      let syncFailed = true
      vi.mocked(messaging.sendMessage).mockImplementation(async (req) => {
        const response = await previous(req)
        return response.type === 'tasks-snapshot'
          ? { ...response, syncFailed }
          : response
      })
      await act(async () => updated({ type: 'tasks-updated' }))
      const failureText = hasCache ? '更新失败' : ''
      expect(container.textContent).toContain(failureText)

      // A partial refresh must not treat a cached snapshot as recovery.
      await act(async () => updated({ type: 'tasks-updated' }))
      expect(container.textContent).toContain(failureText)

      syncFailed = false
      rows = recoveredRows
      rows[0].commentGuide = '后台成功刷新后的引导'
      await act(async () => updated({ type: 'tasks-updated' }))
      expect(container.textContent).toContain('后台成功刷新后的引导')
      expect(container.textContent).not.toContain('更新失败')
      expect(container.textContent).not.toContain('评论方向暂时无法加载')
    })
  }

  it('does not relabel old keywords as requirements in the tweet badge', async () => {
    await act(async () => root.render(<MetadataBadge tasks={rows} />))
    expect(container.querySelector('span')?.title).not.toContain('评论需含')
    expect(container.querySelector('span')?.title).not.toContain('完整原文')
  })
})

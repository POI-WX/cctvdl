import { test, expect, _electron as electron } from '@playwright/test'
import path from 'path'
import os from 'os'
import fs from 'fs'

/**
 * GUI 真实用户流程测试
 * 测试真实的导入→浏览→下载流程（需要网络）
 *
 * 运行方式（需要网络）：
 * npm run build && npx playwright test tests/gui/flow.spec.ts --config=tests/gui/playwright.config.ts
 */

test.describe('真实用户流程', () => {
  let electronApp: any
  let page: any
  let userDataDir: string

  test.beforeAll(async () => {
    // Isolated electron-store so the flow starts from a clean, predictable state.
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cctvdl-e2e-flow-'))
    electronApp = await electron.launch({
      args: [path.join(__dirname, '../../out/main/index.js'), `--user-data-dir=${userDataDir}`],
      env: { ...process.env },
    })
    page = await electronApp.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await page.waitForTimeout(1000)
  })

  test.afterAll(async () => {
    if (electronApp) await electronApp.close()
    try { fs.rmSync(userDataDir, { recursive: true, force: true }) } catch { /* best effort */ }
  })

  test('导入→浏览→选中→下载按钮可用 流程（世界战史）', async () => {
    const COLUMN_URL = 'https://tv.cctv.com/lm/sjzs/index.shtml'

    // 1. 确保在首页
    const homeTab = page.locator('.sidebar-nav-item', { hasText: '首页' })
    await homeTab.click()
    await page.waitForTimeout(500)

    // 2. 导入节目
    const importInput = page.locator('.import-row input')
    await importInput.fill(COLUMN_URL)
    await importInput.press('Enter')

    // 等待导入结果 toast（成功/已存在/失败均会出现，给 CI 充裕时间）
    await expect(page.locator('.el-message').first()).toBeVisible({ timeout: 30000 })

    // 3. 验证节目已导入（在列表中，现在是自定义 .program-item）
    const programRow = page.locator('.program-item')
    await expect(programRow.first()).toBeVisible({ timeout: 15000 })
    await expect(programRow.first().locator('.program-name')).toHaveText('世界战史')

    // 4. 点击节目，加载视频列表
    await programRow.first().click()

    // 5. 等待视频列表出现（video-item 或空状态 hint 均可，给 CI 充裕时间）
    await expect(
      page.locator('.video-item, .video-hint').first()
    ).toBeVisible({ timeout: 15000 })

    // 6. 验证视频列表（现在是自定义 .video-item）
    const videoItems = page.locator('.video-item')
    const videoCount = await videoItems.count()
    const hasHint = await page.locator('.video-hint').count() > 0
    // Either we found video rows, or the list legitimately has no data this month.
    expect(videoCount > 0 || hasHint).toBe(true)

    if (videoCount > 0) {
      // 7. 选中第一个视频
      const firstCheckbox = videoItems.first().locator('.el-checkbox__inner')
      await firstCheckbox.click()

      // 8. 下载按钮应该变为可用
      const downloadBtn = page.locator('button', { hasText: /下载选中/ })
      await expect(downloadBtn).toBeEnabled()

      const btnText = await downloadBtn.textContent()
      expect(btnText).toMatch(/下载选中/)
    }
  })

  test('导入具体节目 URL 获取正确栏目', async () => {
    const EPISODE_URL = 'https://tv.cctv.com/2021/02/25/VIDE8pDjqmayLVYL1b6JXxyo210225.shtml'

    const homeTab = page.locator('.sidebar-nav-item', { hasText: '首页' })
    await homeTab.click()
    await page.waitForTimeout(500)

    const importInput = page.locator('.import-row input')
    await importInput.fill(EPISODE_URL)
    await importInput.press('Enter')

    // 等待导入结果 toast（给 CI 充裕时间）
    await expect(page.locator('.el-message').first()).toBeVisible({ timeout: 30000 })

    // Should succeed or show "already exists"
    const messages = await page.locator('.el-message').allTextContents()
    const hasSuccess = messages.some(m => m.includes('导入成功') || m.includes('已存在'))
    const hasError = messages.some(m => m.includes('导入失败'))
    expect(hasSuccess || !hasError).toBe(true)
  })

  test('导入 4K 选集型节目后隐藏月份并显示选集列表', async () => {
    const ALBUM_URL = 'https://tv.cctv.com/2024/11/30/VIDEkLRS36ABdGAb0llIYJAR241130.shtml'

    const homeTab = page.locator('.sidebar-nav-item', { hasText: '首页' })
    await homeTab.click()
    await page.waitForTimeout(500)

    const importInput = page.locator('.import-row input')
    await importInput.fill(ALBUM_URL)
    await importInput.press('Enter')

    await expect(page.locator('.el-message').first()).toBeVisible({ timeout: 30000 })

    const programRow = page.locator('.program-item', { hasText: /跟着唐诗去旅行|唐诗/ }).first()
    await expect(programRow).toBeVisible({ timeout: 15000 })
    await programRow.click()

    await expect(page.locator('.month-row')).toHaveCount(0)
    await expect(page.locator('.single-mode-label')).toContainText('选集', { timeout: 15000 })
    await expect(page.locator('button', { hasText: '下载本月' })).toHaveCount(0)
    await expect(page.locator('.video-item').first()).toBeVisible({ timeout: 20000 })

    await page.locator('.video-item').first().locator('.el-checkbox__inner').click()
    await page.locator('button', { hasText: '查看已选' }).click()
    await expect(page.locator('.selected-videos-panel')).toBeVisible()
    await expect(page.locator('.selected-video-group-name', { hasText: /跟着唐诗去旅行|唐诗/ })).toBeVisible()
  })

  test('历史 VIDA 栏目仍显示月份和下载本月', async () => {
    test.setTimeout(60000)
    const importInput = page.locator('.import-row input')
    await importInput.fill('https://ent.cctv.com/2015/07/21/VIDA1437462909085973.shtml')
    await importInput.press('Enter')
    await expect(page.locator('.program-item', { hasText: '文化十分' })).toBeVisible({ timeout: 30000 })

    const monthInput = page.locator('.month-row input')
    await expect(monthInput).toBeVisible()
    await monthInput.fill('2015-06')
    await monthInput.press('Enter')
    await expect(page.locator('.video-item', { hasText: /文化十分.*20150622/ }).first()).toBeVisible({ timeout: 30000 })
    if (await page.locator('.footer-selection-count').count()) {
      await page.getByRole('button', { name: '更多下载方式' }).click()
      await expect(page.getByText(/下载本月全部/)).toBeVisible()
      await page.getByRole('button', { name: '更多下载方式' }).click()
    } else {
      await expect(page.locator('button', { hasText: '下载本月' })).toBeVisible()
    }
    await expect(page.locator('.single-mode-label', { hasText: '选集' })).toHaveCount(0)

    // The album is too large to reach 2019 by walking only from its oldest
    // page. Switching to a recent month must load from the nearer edge.
    await monthInput.fill('2019-06')
    await monthInput.press('Enter')
    await expect(page.locator('.video-item').first()).toBeVisible({ timeout: 30000 })

    const bounds = await page.evaluate(async () => {
      const program = (await window.cctvdlApi.getPrograms()).find(p => p.name.includes('文化十分'))
      if (!program) throw new Error('文化十分栏目未导入')
      return window.cctvdlApi.getProgramMonthBounds(program)
    })
    expect(bounds.earliest).toBe('201506')
    // This column is still airing; the latest month advances with new episodes.
    expect(bounds.latest).toMatch(/^\d{6}$/)
    expect(Number(bounds.latest)).toBeGreaterThanOrEqual(201906)

    await monthInput.blur()
    await expect(page.locator('.earliest-month-btn')).toBeEnabled({ timeout: 30000 })
    await page.locator('.earliest-month-btn').click()
    await expect(monthInput).toHaveValue('2015年6月')
    await expect(page.locator('.video-item', { hasText: /文化十分.*20150622/ }).first()).toBeVisible({ timeout: 30000 })

    await page.locator('.latest-month-btn').click()
    await expect(monthInput).toHaveValue(`${bounds.latest.slice(0, 4)}年${Number(bounds.latest.slice(4))}月`)
    await expect(page.locator('.video-item').first()).toBeVisible({ timeout: 30000 })
  })

  test('设置页修改后保存并恢复为未修改状态', async () => {
    const settingsTab = page.locator('.sidebar-nav-item', { hasText: '设置' })
    await settingsTab.click()
    await page.waitForTimeout(500)

    // Verify current slider value
    const concurrencySpan = page.locator('.settings-item', { hasText: '下载线程数' }).locator('.thread-value')
    const currentVal = await concurrencySpan.textContent()
    expect(['8', '4', '2', '1', '3', '5', '6', '7', '9', '10', '11', '12', '13', '14', '15', '16']).toContain(currentVal?.trim())

    const darkSwitch = page.locator('.settings-item', { hasText: '深色模式' }).locator('.el-switch')
    await darkSwitch.click()
    const saveBtn = page.locator('.settings-save-btn')
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()
    await page.waitForTimeout(500)

    await expect(saveBtn).toBeDisabled()
    await expect(page.locator('.settings-last-saved')).toContainText('已保存')
  })
})

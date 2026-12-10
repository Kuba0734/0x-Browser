import { join } from 'node:path'
import {
  BrowserWindow,
  WebContentsView,
  type BrowserWindowConstructorOptions,
  type Event,
  type ContextMenuParams,
  type Input,
  type WebContents
} from 'electron'
import type { BrowserState, PerfTab } from '../shared/types'
import { applyUserAgent, entersGoogleSignIn, userAgentFor } from './compat'
import { dispatchExtensionEvent } from './extensions'
import { cachedFavicon, resolveFavicon } from './favicons'
import { recordVisit, updateTitle } from './history'
import { getSettings } from './settings'
import { HOME_URL, isInternalUrl, isWebUrl } from './url'

export type Tab = {
  id: number
  owner: TabManager
  view: WebContentsView | null
  title: string
  url: string
  favicon: string
  loading: boolean
  sleeping: boolean
  loadStart: number
  loadMs: number
  openerId?: number
  sleepTimer?: NodeJS.Timeout
}

export type SavedWindow = { tabs: { url: string; title: string }[]; activeIndex: number }

type InputHandler = (event: Event, input: Input) => void

type Options = {
  onChange: (state: BrowserState) => void
  onInput: InputHandler
  canCloseWindow: () => boolean
  onContextMenu: (contents: WebContents, params: ContextMenuParams) => void
}

const DEFAULT_CHROME_HEIGHT = 84

const SIGN_IN_SIZE = { width: 500, height: 680 }

const originOf = (url: string) => (isWebUrl(url) ? new URL(url).origin : '')

const backgroundFor = (url: string) => (isInternalUrl(url) ? '#0a0a0b' : '#ffffff')

let nextTabId = 1

const webPreferences = () => ({
  preload: join(__dirname, '../preload/index.js'),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  plugins: true
})

function watchNavigation(contents: WebContents, onSignIn?: (url: string) => void): void {
  // Web pages may never navigate into internal ox:// pages.
  const guard = (event: Event, url: string) => {
    if (isInternalUrl(url) && !isInternalUrl(contents.getURL())) event.preventDefault()
  }
  const setUserAgent = (event: { url: string; isMainFrame: boolean }) => {
    if (event.isMainFrame) applyUserAgent(contents, event.url)
  }
  const navigate = (event: Event & { url: string; isMainFrame: boolean }) => {
    guard(event, event.url)
    if (event.isMainFrame && entersGoogleSignIn(contents.getURL(), event.url)) {
      event.preventDefault()
      const { url } = event
      if (onSignIn) return onSignIn(url)
      setImmediate(() =>
        contents.loadURL(url, { userAgent: userAgentFor(url) }).catch(() => undefined)
      )
      return
    }
    setUserAgent(event)
  }
  contents.on('will-navigate', navigate)
  contents.on('will-redirect', navigate)
  contents.on('did-start-navigation', (event) => {
    if (!event.isSameDocument) setUserAgent(event)
  })
}

export class TabManager {
  private readonly tabs: Tab[] = []
  private readonly win: BrowserWindow
  private readonly options: Options
  private activeId = -1
  private chromeHeight = DEFAULT_CHROME_HEIGHT
  private sidebarWidth = 0
  private fullScreenId = -1

  constructor(win: BrowserWindow, options: Options) {
    this.win = win
    this.options = options
    win.on('resize', () => this.layout())
    win.on('leave-full-screen', () => {
      this.fullScreenId = -1
      this.layout()
    })
  }

  private get active(): Tab | undefined {
    return this.tabs.find((tab) => tab.id === this.activeId)
  }

  get activeContents() {
    return this.active?.view?.webContents
  }

  private byId(id: number): Tab | undefined {
    return this.tabs.find((tab) => tab.id === id)
  }

  has(id: number): boolean {
    return !!this.byId(id)
  }

  owns(contents: WebContents): boolean {
    return this.tabs.some((tab) => tab.view?.webContents === contents)
  }

  get contentTop(): number {
    return this.chromeHeight
  }

  get contentLeft(): number {
    return this.sidebarWidth
  }

  get size(): number {
    return this.tabs.length
  }

  private newTab(url: string, title = '', sleeping = false): Tab {
    return {
      id: nextTabId++,
      owner: this,
      view: null,
      title,
      url,
      favicon: sleeping ? cachedFavicon(url) : '',
      loading: false,
      sleeping,
      loadStart: 0,
      loadMs: 0
    }
  }

  create(url = HOME_URL, index = this.tabs.length): void {
    const tab = this.newTab(url)
    this.tabs.splice(index, 0, tab)
    this.load(tab, url)
    this.activate(tab.id)
  }

  // Tabs opened by window.open keep the WebContents Chromium created, so window.opener survives.
  // Sign-in flows ("Continue" on Google's account chooser) report back through it.
  openFromOpener(
    url: string,
    options: BrowserWindowConstructorOptions,
    background: boolean,
    openerId: number
  ): WebContents {
    const tab = this.newTab(url)
    tab.openerId = openerId
    const opener = this.byId(openerId)
    this.tabs.splice(opener ? this.tabs.indexOf(opener) + 1 : this.tabs.length, 0, tab)
    const view = this.createView(tab, options)
    view.setBackgroundColor(backgroundFor(url))
    const contents = view.webContents
    applyUserAgent(contents, url)
    if (entersGoogleSignIn('', url))
      setImmediate(() =>
        contents.loadURL(url, { userAgent: userAgentFor(url) }).catch(() => undefined)
      )
    if (background) this.emit()
    else this.activate(tab.id)
    return contents
  }

  tabInfo(id: number) {
    const tab = this.byId(id)
    if (!tab) return null
    return {
      url: tab.url,
      index: this.tabs.indexOf(tab),
      count: this.tabs.length,
      active: tab.id === this.activeId,
      sleeping: tab.sleeping,
      muted: !!tab.view?.webContents.isAudioMuted()
    }
  }

  reloadTab(id: number): void {
    const tab = this.byId(id)
    if (tab?.view) tab.view.webContents.reload()
    else if (tab) this.activate(id)
  }

  duplicate(id: number): void {
    const tab = this.byId(id)
    if (tab) this.create(tab.url, this.tabs.indexOf(tab) + 1)
  }

  setMuted(id: number, muted: boolean): void {
    const contents = this.byId(id)?.view?.webContents
    if (!contents) return
    contents.setAudioMuted(muted)
    this.emit()
  }

  closeOthers(id: number): void {
    for (const tab of [...this.tabs]) if (tab.id !== id) this.close(tab.id)
  }

  closeToRight(id: number): void {
    const index = this.tabs.findIndex((tab) => tab.id === id)
    if (index >= 0) for (const tab of this.tabs.slice(index + 1)) this.close(tab.id)
  }

  snapshot(): SavedWindow {
    return {
      tabs: this.tabs.map(({ url, title }) => ({ url, title })),
      activeIndex: Math.max(
        0,
        this.tabs.findIndex((tab) => tab.id === this.activeId)
      )
    }
  }

  restore(saved: SavedWindow): boolean {
    for (const { url, title } of saved.tabs) this.tabs.push(this.newTab(url, title, true))
    if (!this.tabs.length) return false
    this.activate(this.tabs[Math.min(saved.activeIndex, this.tabs.length - 1)].id)
    return true
  }

  openOrActivate(url: string): void {
    const existing = this.tabs.find((tab) => tab.url === url)
    if (existing) this.activate(existing.id)
    else this.create(url)
  }

  close(id: number): void {
    const tab = this.byId(id)
    if (!tab) return
    if (this.tabs.length === 1 && this.options.canCloseWindow()) {
      this.win.close()
      return
    }
    this.release(tab)
    this.destroyView(tab)
    this.emit()
  }

  closeActive(): void {
    this.close(this.activeId)
  }

  move(id: number, index: number): void {
    const tab = this.byId(id)
    if (!tab) return
    this.tabs.splice(this.tabs.indexOf(tab), 1)
    this.tabs.splice(Math.max(0, Math.min(index, this.tabs.length)), 0, tab)
    this.emit()
  }

  detach(id: number, allowLast = false): Tab | null {
    const tab = this.byId(id)
    if (!tab || (this.tabs.length < 2 && !allowLast)) return null
    if (tab.view) this.win.contentView.removeChildView(tab.view)
    if (this.fullScreenId === id) {
      this.fullScreenId = -1
      this.win.setFullScreen(false)
    }
    if (this.tabs.length === 1) {
      this.tabs.length = 0
      clearTimeout(tab.sleepTimer)
      setImmediate(() => this.win.close())
      return tab
    }
    this.release(tab)
    this.emit()
    return tab
  }

  adopt(tab: Tab, index = this.tabs.length): void {
    tab.owner = this
    this.tabs.splice(Math.max(0, Math.min(index, this.tabs.length)), 0, tab)
    if (tab.view) this.win.contentView.addChildView(tab.view)
    this.activate(tab.id)
  }

  destroyAll(): void {
    const tabs = this.tabs.splice(0)
    for (const tab of tabs) {
      clearTimeout(tab.sleepTimer)
      const view = tab.view
      tab.view = null
      view?.webContents.close()
    }
  }

  activate(id: number): void {
    const tab = this.byId(id)
    if (!tab) return
    const previous = this.active
    if (this.fullScreenId !== -1 && this.fullScreenId !== id) {
      this.fullScreenId = -1
      this.win.setFullScreen(false)
    }
    this.activeId = id
    clearTimeout(tab.sleepTimer)
    if (previous && previous !== tab) this.scheduleSleep(previous)
    if (tab.sleeping) this.wake(tab)
    for (const other of this.tabs) other.view?.setVisible(other.id === id)
    this.layout()
    if (tab.url === HOME_URL) this.win.webContents.focus()
    else tab.view?.webContents.focus()
    this.emit()
  }

  activateRelative(offset: number): void {
    const index = this.tabs.findIndex((tab) => tab.id === this.activeId)
    const count = this.tabs.length
    this.activate(this.tabs[(index + offset + count) % count].id)
  }

  activateIndex(index: number): void {
    const tab = index < 0 ? this.tabs.at(-1) : this.tabs[index]
    if (tab) this.activate(tab.id)
  }

  navigate(url: string): void {
    const tab = this.active
    if (tab) this.load(tab, url)
  }

  goBack(): void {
    this.activeContents?.navigationHistory.goBack()
  }

  goForward(): void {
    this.activeContents?.navigationHistory.goForward()
  }

  reload(ignoreCache = false): void {
    if (ignoreCache) this.activeContents?.reloadIgnoringCache()
    else this.activeContents?.reload()
  }

  stop(): void {
    this.activeContents?.stop()
  }

  toggleDevTools(): void {
    this.activeContents?.toggleDevTools()
  }

  setInsets(top: number, left: number): void {
    this.chromeHeight = top
    this.sidebarWidth = left
    this.layout()
  }

  sleep(id: number): void {
    const tab = this.byId(id)
    if (!tab || tab.id === this.activeId || tab.sleeping) return
    this.destroyView(tab)
    tab.sleeping = true
    tab.loading = false
    this.emit()
  }

  sleepInactive(): void {
    for (const tab of this.tabs) this.sleep(tab.id)
  }

  wakeTab(id: number): void {
    const tab = this.byId(id)
    if (tab?.sleeping) {
      this.wake(tab)
      this.emit()
    }
  }

  rescheduleSleep(): void {
    for (const tab of this.tabs) if (tab.id !== this.activeId) this.scheduleSleep(tab)
  }

  perfTabs(): (PerfTab & { pid: number })[] {
    return this.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      url: tab.url,
      active: tab.id === this.activeId,
      sleeping: tab.sleeping,
      memoryKB: 0,
      cpu: 0,
      loadMs: tab.loadMs,
      pid: tab.view?.webContents.getOSProcessId() ?? -1
    }))
  }

  private release(tab: Tab): void {
    const index = this.tabs.indexOf(tab)
    if (this.tabs.length === 1) this.create()
    else if (tab.id === this.activeId)
      this.activate((this.tabs[index + 1] ?? this.tabs[index - 1]).id)
    this.tabs.splice(this.tabs.indexOf(tab), 1)
    clearTimeout(tab.sleepTimer)
  }

  private wake(tab: Tab): void {
    tab.sleeping = false
    this.load(tab, tab.url)
  }

  private scheduleSleep(tab: Tab): void {
    clearTimeout(tab.sleepTimer)
    const minutes = getSettings().sleepAfterMinutes
    if (minutes <= 0 || tab.sleeping) return
    tab.sleepTimer = setTimeout(() => {
      if (tab.view?.webContents.isCurrentlyAudible()) this.scheduleSleep(tab)
      else this.sleep(tab.id)
    }, minutes * 60_000)
  }

  private destroyView(tab: Tab): void {
    const view = tab.view
    if (!view) return
    tab.view = null
    this.win.contentView.removeChildView(view)
    view.webContents.close()
  }

  // A page sending its tab to Google sign-in gets a popup instead. When Google sends the user back
  // to the site, the tab loads that address and the popup closes.
  private openSignInWindow(tab: Tab, url: string): void {
    if (this.win.isDestroyed()) return
    const popup = new BrowserWindow({
      ...SIGN_IN_SIZE,
      parent: this.win,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: webPreferences()
    })
    popup.removeMenu()
    const contents = popup.webContents
    contents.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) tab.owner.create(url)
      return { action: 'deny' }
    })
    watchNavigation(contents)
    const finish = (event: Event & { url: string; isMainFrame: boolean }) => {
      if (!event.isMainFrame || !isWebUrl(event.url) || entersGoogleSignIn('', event.url)) return
      event.preventDefault()
      const owner = tab.owner
      if (owner.has(tab.id)) {
        tab.sleeping = false
        owner.load(tab, event.url)
        owner.activate(tab.id)
      }
      popup.close()
    }
    contents.on('will-navigate', finish)
    contents.on('will-redirect', finish)
    applyUserAgent(contents, url)
    contents.loadURL(url, { userAgent: userAgentFor(url) }).catch(() => undefined)
  }

  private load(tab: Tab, url: string): void {
    const view = tab.view ?? this.createView(tab)
    tab.url = url
    view.setBackgroundColor(backgroundFor(url))
    view.webContents.loadURL(url, { userAgent: userAgentFor(url) }).catch(() => undefined)
    this.emit()
  }

  // Tabs can move between windows, so view events always go to the tab's current owner.
  private createView(tab: Tab, opened?: BrowserWindowConstructorOptions): WebContentsView {
    const view = new WebContentsView(opened ?? { webPreferences: webPreferences() })
    tab.view = view
    const contents = view.webContents
    const openTab = ({ url }: { url: string }) => {
      if (isWebUrl(url)) tab.owner.create(url)
      return { action: 'deny' as const }
    }
    // Sign-in flows ("Sign in with Google" etc.) need window.opener, so window.open with window
    // features gets a sandboxed popup window and new tabs adopt the opened WebContents.
    // Google sign-in only completes reliably in a popup, so it always gets one, even when opened as a tab.
    contents.setWindowOpenHandler((details) => {
      if (!isWebUrl(details.url)) return openTab(details)
      const signIn = entersGoogleSignIn('', details.url)
      if (details.disposition === 'new-window' || signIn)
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            ...(details.disposition === 'new-window' ? {} : SIGN_IN_SIZE),
            autoHideMenuBar: true,
            backgroundColor: '#ffffff',
            webPreferences: webPreferences()
          }
        }
      if (details.disposition === 'foreground-tab' || details.disposition === 'background-tab')
        return {
          action: 'allow',
          outlivesOpener: true,
          overrideBrowserWindowOptions: { webPreferences: webPreferences() },
          createWindow: (options) =>
            tab.owner.openFromOpener(
              details.url,
              options,
              details.disposition === 'background-tab',
              tab.id
            )
        }
      return openTab(details)
    })
    contents.on('did-create-window', (popup, { url }) => {
      popup.removeMenu()
      popup.webContents.setWindowOpenHandler(openTab)
      watchNavigation(popup.webContents)
      applyUserAgent(popup.webContents, url)
      if (entersGoogleSignIn('', url))
        popup.webContents.loadURL(url, { userAgent: userAgentFor(url) }).catch(() => undefined)
    })
    watchNavigation(contents, (url) => tab.owner.openSignInWindow(tab, url))
    const navigation = () => ({
      tabId: contents.id,
      frameId: 0,
      parentFrameId: -1,
      url: contents.getURL(),
      timeStamp: Date.now()
    })
    contents.on('did-navigate', () =>
      dispatchExtensionEvent('webNavigation.onCommitted', {
        ...navigation(),
        transitionType: 'link',
        transitionQualifiers: []
      })
    )
    contents.on('dom-ready', () =>
      dispatchExtensionEvent('webNavigation.onDOMContentLoaded', navigation())
    )
    contents.on('before-input-event', (event, input) => tab.owner.options.onInput(event, input))
    contents.on('context-menu', (_event, params) =>
      tab.owner.options.onContextMenu(contents, params)
    )
    contents.on('did-start-loading', () =>
      tab.owner.patch(tab, { loading: true, loadStart: Date.now() })
    )
    contents.on('did-stop-loading', () => {
      const loadMs = tab.loadStart ? Date.now() - tab.loadStart : tab.loadMs
      tab.owner.patch(tab, { loading: false, loadMs })
      if (!tab.favicon) tab.owner.updateFavicon(tab, [])
    })
    contents.on('page-title-updated', (_event, title) => {
      updateTitle(contents.getURL(), title)
      tab.owner.patch(tab, { title })
    })
    contents.on('page-favicon-updated', (_event, icons) => tab.owner.updateFavicon(tab, icons))
    contents.on('audio-state-changed', () => tab.owner.patch(tab, {}))
    contents.on('enter-html-full-screen', () => tab.owner.setFullScreen(tab, true))
    contents.on('leave-html-full-screen', () => tab.owner.setFullScreen(tab, false))
    // A page closing itself (window.close) destroys its WebContents; the tab must not keep the dead view.
    // Sign-in tabs close themselves after reporting back, so the tab that opened them comes to the front.
    contents.once('destroyed', () => {
      if (tab.view !== view) return
      tab.view = null
      const owner = tab.owner
      if (!owner.win.isDestroyed()) owner.win.contentView.removeChildView(view)
      if (!owner.has(tab.id)) return
      if (tab.id === owner.activeId && tab.openerId !== undefined && owner.has(tab.openerId))
        owner.activate(tab.openerId)
      owner.close(tab.id)
    })
    contents.on('did-navigate', (_event, url) => {
      recordVisit(url, '')
      view.setBackgroundColor(backgroundFor(url))
      tab.owner.patch(tab, { url, favicon: cachedFavicon(url) })
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return
      recordVisit(url, '')
      tab.owner.patch(tab, { url })
    })
    this.win.contentView.addChildView(view)
    view.setVisible(tab.id === this.activeId)
    this.layout()
    return view
  }

  private updateFavicon(tab: Tab, candidates: string[]): void {
    const origin = originOf(tab.url)
    resolveFavicon(tab.url, candidates).then((favicon) => {
      if (favicon && originOf(tab.url) === origin && tab.owner.tabs.includes(tab))
        tab.owner.patch(tab, { favicon })
    })
  }

  private patch(tab: Tab, changes: Partial<Tab>): void {
    Object.assign(tab, changes)
    if (this.tabs.includes(tab)) this.emit()
  }

  private setFullScreen(tab: Tab, on: boolean): void {
    if (this.win.isDestroyed() || (on && tab.id !== this.activeId)) return
    if (this.fullScreenId === (on ? tab.id : -1)) return
    this.fullScreenId = on ? tab.id : -1
    this.win.setFullScreen(on)
    this.layout()
  }

  private layout(): void {
    const view = this.active?.view
    if (!view || this.win.isDestroyed()) return
    const [width, height] = this.win.getContentSize()
    const top = this.fullScreenId === this.activeId ? 0 : this.chromeHeight
    const left = this.fullScreenId === this.activeId ? 0 : this.sidebarWidth
    view.setBounds({
      x: left,
      y: top,
      width: Math.max(0, width - left),
      height: Math.max(0, height - top)
    })
  }

  private emit(): void {
    this.options.onChange({
      activeId: this.activeId,
      tabs: this.tabs.map((tab) => {
        const contents = tab.view?.webContents
        const history = contents?.navigationHistory
        return {
          id: tab.id,
          title: tab.title,
          url: tab.url,
          favicon: tab.favicon,
          loading: tab.loading,
          sleeping: tab.sleeping,
          audible: !!contents?.isCurrentlyAudible(),
          muted: !!contents?.isAudioMuted(),
          canGoBack: history?.canGoBack() ?? false,
          canGoForward: history?.canGoForward() ?? false
        }
      })
    })
  }
}

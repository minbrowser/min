var urlParser = require('util/urlParser.js')
var settings = require('util/settings/settings.js')

/* implements selecting webviews, switching between them, and creating new ones. */

var placeholderImg = document.getElementById('webview-placeholder')

var hasSeparateTitlebar = settings.get('useSeparateTitlebar')
var windowIsMaximized = false // affects navbar height on Windows
var windowIsFullscreen = false

function captureCurrentTab (options) {
  if (tabs.get(tabs.getSelected()).private) {
    // don't capture placeholders for private tabs
    return
  }

  if (webviews.placeholderRequests.length > 0 && !(options && options.forceCapture === true)) {
    // capturePage doesn't work while the view is hidden
    return
  }

  ipc.send('getCapture', {
    id: webviews.selectedId,
    width: Math.round(window.innerWidth / 10),
    height: Math.round(window.innerHeight / 10)
  })
}

// called whenever a new page starts loading, or an in-page navigation occurs
function onPageURLChange (tab, url) {
  if (url.indexOf('https://') === 0 || url.indexOf('about:') === 0 || url.indexOf('chrome:') === 0 || url.indexOf('file://') === 0 || url.indexOf('min://') === 0) {
    tabs.update(tab, {
      secure: true,
      url: url
    })
  } else {
    tabs.update(tab, {
      secure: false,
      url: url
    })
  }

  webviews.callAsync(tab, 'setVisualZoomLevelLimits', [1, 3])
}

// called whenever a navigation finishes
function onNavigate (tabId, url, isInPlace, isMainFrame, frameProcessId, frameRoutingId) {
  if (isMainFrame) {
    onPageURLChange(tabId, url)
  }
}

// called whenever the page finishes loading
function onPageLoad (tabId) {
  // capture a preview image if a new page has been loaded
  if (tabId === tabs.getSelected()) {
    setTimeout(function () {
      // sometimes the page isn't visible until a short time after the did-finish-load event occurs
      captureCurrentTab()
    }, 250)
  }
}

function scrollOnLoad (tabId, scrollPosition) {
  const listener = function (eTabId) {
    if (eTabId === tabId) {
      // the scrollable content may not be available until some time after the load event, so attempt scrolling several times
      // but stop once we've successfully scrolled once so we don't overwrite user scroll attempts that happen later
      for (let i = 0; i < 3; i++) {
        var done = false
        setTimeout(function () {
          if (!done) {
            webviews.callAsync(tabId, 'executeJavaScript', `
            (function() {
              window.scrollTo(0, ${scrollPosition})
              return window.scrollY === ${scrollPosition}
            })()
            `, function (err, completed) {
              if (!err && completed) {
                done = true
              }
            })
          }
        }, 750 * i)
      }
      webviews.unbindEvent('did-finish-load', listener)
    }
  }
  webviews.bindEvent('did-finish-load', listener)
}

function setAudioMutedOnCreate (tabId, muted) {
  const listener = function () {
    webviews.callAsync(tabId, 'setAudioMuted', muted)
    webviews.unbindEvent('did-navigate', listener)
  }
  webviews.bindEvent('did-navigate', listener)
}

const webviews = {
  viewFullscreenMap: {}, // tabId, isFullscreen
  selectedId: null,
  paneIds: [],
  activePane: 0,
  sidePanel: {
    id: 'side-panel-' + window.windowId,
    open: false,
    mobile: false,
    private: false,
    collapsed: false,
    position: 'right',
    width: null
  },
  placeholderRequests: [],
  asyncCallbacks: {},
  internalPages: {
    error: 'min://app/pages/error/index.html'
  },
  events: [],
  IPCEvents: [],
  hasViewForTab: function(tabId) {
    return tabId && tasks.getTaskContainingTab(tabId) && tasks.getTaskContainingTab(tabId).tabs.get(tabId).hasWebContents
  },
  bindEvent: function (event, fn) {
    webviews.events.push({
      event: event,
      fn: fn
    })
  },
  unbindEvent: function (event, fn) {
    for (var i = 0; i < webviews.events.length; i++) {
      if (webviews.events[i].event === event && webviews.events[i].fn === fn) {
        webviews.events.splice(i, 1)
        i--
      }
    }
  },
  emitEvent: function (event, tabId, args) {
    if (!webviews.hasViewForTab(tabId)) {
      // the view could have been destroyed between when the event was occured and when it was recieved in the UI process, see https://github.com/minbrowser/min/issues/604#issuecomment-419653437
      return
    }
    webviews.events.forEach(function (ev) {
      if (ev.event === event) {
        ev.fn.apply(this, [tabId].concat(args))
      }
    })
  },
  bindIPC: function (name, fn) {
    webviews.IPCEvents.push({
      name: name,
      fn: fn
    })
  },
  viewMargins: [0, 0, 0, 0], // top, right, bottom, left
  adjustMargin: function (margins) {
    for (var i = 0; i < margins.length; i++) {
      webviews.viewMargins[i] += margins[i]
    }
    webviews.resize()
  },
  getViewBounds: function () {
    return webviews.getViewBoundsForId(webviews.selectedId)
  },
  getFullViewBounds: function () {
    if (webviews.viewFullscreenMap[webviews.selectedId]) {
      return {
        x: 0,
        y: 0,
        width: window.innerWidth,
        height: window.innerHeight
      }
    } else {
      if (!hasSeparateTitlebar && (window.platformType === 'linux' || window.platformType === 'windows') && !windowIsMaximized && !windowIsFullscreen) {
        var navbarHeight = 48
      } else {
        var navbarHeight = 36
      }

      const viewMargins = webviews.viewMargins
      return {
        x: 0 + Math.round(viewMargins[3]),
        y: 0 + Math.round(viewMargins[0]) + navbarHeight,
        width: window.innerWidth - Math.round(viewMargins[1] + viewMargins[3]),
        height: window.innerHeight - Math.round(viewMargins[0] + viewMargins[2]) - navbarHeight
      }
    }
  },
  getViewBoundsForId: function (id) {
    const bounds = webviews.getFullViewBounds()
    if (id === webviews.sidePanel.id) {
      return webviews.getSidePanelBounds()
    }

    if (webviews.sidePanel.open && !webviews.viewFullscreenMap[webviews.selectedId]) {
      const reservedWidth = webviews.getSidePanelVisibleWidth() + 6
      bounds.width = Math.max(0, bounds.width - reservedWidth)
      if (webviews.sidePanel.position === 'left') {
        bounds.x += reservedWidth
      }
    }

    if (webviews.paneIds.length !== 2 || webviews.viewFullscreenMap[webviews.selectedId]) {
      return bounds
    }

    const dividerWidth = 6
    const paneWidth = Math.floor((bounds.width - dividerWidth) / 2)
    const paneIndex = webviews.paneIds.indexOf(id)
    return {
      x: bounds.x + (paneIndex === 1 ? paneWidth + dividerWidth : 0),
      y: bounds.y,
      width: paneIndex === 1 ? bounds.width - paneWidth - dividerWidth : paneWidth,
      height: bounds.height
    }
  },
  getSidePanelWidth: function () {
    const limits = webviews.getSidePanelWidthLimits()
    const width = Number.isFinite(webviews.sidePanel.width) ? webviews.sidePanel.width : limits.defaultWidth
    return Math.min(limits.maxWidth, Math.max(limits.minWidth, width))
  },
  getSidePanelWidthLimits: function () {
    const availableWidth = webviews.getFullViewBounds().width
    const minWidth = Math.min(220, Math.max(64, Math.round(availableWidth * 0.25)))
    const maxWidth = Math.max(minWidth, Math.min(Math.round(availableWidth * 0.65), availableWidth - 240))
    const defaultWidth = Math.min(maxWidth, Math.max(minWidth, Math.round(availableWidth * 0.36)))
    return { minWidth, maxWidth, defaultWidth }
  },
  getSidePanelVisibleWidth: function () {
    return webviews.sidePanel.collapsed ? 56 : webviews.getSidePanelWidth()
  },
  getSidePanelBounds: function () {
    const bounds = webviews.getFullViewBounds()
    const panelWidth = webviews.getSidePanelWidth()
    return {
      x: webviews.sidePanel.position === 'left' ? bounds.x : bounds.x + bounds.width - panelWidth,
      y: bounds.y + 36,
      width: panelWidth,
      height: Math.max(0, bounds.height - 36)
    }
  },
  getVisibleViewBounds: function () {
    const isFullscreen = webviews.viewFullscreenMap[webviews.selectedId]
    const visibleIds = isFullscreen ? [webviews.selectedId] : webviews.paneIds.slice()
    if (webviews.sidePanel.open && !webviews.sidePanel.collapsed && !isFullscreen) {
      visibleIds.push(webviews.sidePanel.id)
    }
    return visibleIds.map(id => ({ id, bounds: webviews.getViewBoundsForId(id) }))
  },
  add: function (tabId, existingViewId) {
    var tabData = tabs.get(tabId)

    // needs to be called before the view is created to that its listeners can be registered
    if (tabData.scrollPosition) {
      scrollOnLoad(tabId, tabData.scrollPosition)
    }

    if (tabData.muted) {
      setAudioMutedOnCreate(tabId, tabData.muted)
    }

    // if the tab is private, we want to partition it. See http://electron.atom.io/docs/v0.34.0/api/web-view-tag/#partition
    // since tab IDs are unique, we can use them as partition names
    if (tabData.private === true) {
      var partition = tabId.toString() // options.tabId is a number, which remote.session.fromPartition won't accept. It must be converted to a string first
    }

    ipc.send('createView', {
      existingViewId,
      id: tabId,
      webPreferences: {
        partition: partition || 'persist:webcontent'
      },
      boundsString: JSON.stringify(webviews.getViewBounds()),
      events: webviews.events.map(e => e.event).filter((i, idx, arr) => arr.indexOf(i) === idx)
    })

    if (!existingViewId) {
      if (tabData.url) {
        ipc.send('loadURLInView', { id: tabData.id, url: urlParser.parse(tabData.url) })
      } else if (tabData.private) {
        // workaround for https://github.com/minbrowser/min/issues/872
        ipc.send('loadURLInView', { id: tabData.id, url: urlParser.parse('min://newtab') })
      }
    }

    tasks.getTaskContainingTab(tabId).tabs.update(tabId, {
      hasWebContents: true
    })
  },
  setSelected: function (id, options) { // options.focus - whether to focus the view. Defaults to true.
    webviews.emitEvent('view-hidden', webviews.selectedId)

    if (webviews.paneIds.length === 2) {
      const paneIndex = webviews.paneIds.indexOf(id)
      if (paneIndex === -1) {
        webviews.paneIds[webviews.activePane] = id
      } else {
        webviews.activePane = paneIndex
      }
    } else {
      webviews.paneIds = [id]
      webviews.activePane = 0
    }

    webviews.selectedId = id

    // create the view if it doesn't already exist
    if (!webviews.hasViewForTab(id)) {
      webviews.add(id)
    }
    webviews.paneIds.forEach(function (paneId) {
      if (!webviews.hasViewForTab(paneId)) {
        webviews.add(paneId)
      }
    })

    if (webviews.placeholderRequests.length > 0) {
      // update the placeholder instead of showing the actual view
      webviews.requestPlaceholder()
      return
    }

    ipc.send('setViews', {
      views: webviews.getVisibleViewBounds(),
      focusedId: id,
      focus: !options || options.focus !== false
    })
    webviews.emitEvent('view-shown', id)
  },
  openSplitView: function (id) {
    if (!webviews.selectedId || id === webviews.selectedId) {
      return false
    }

    if (webviews.paneIds.length !== 2) {
      webviews.paneIds = [webviews.selectedId, id]
      webviews.activePane = 1
    } else {
      let paneIndex = webviews.paneIds.indexOf(id)
      if (paneIndex === -1) {
        paneIndex = 1 - webviews.activePane
        webviews.paneIds[paneIndex] = id
      }
      webviews.activePane = paneIndex
    }
    return true
  },
  closeSplitView: function () {
    if (webviews.paneIds.length !== 2) {
      return
    }
    webviews.paneIds = webviews.selectedId ? [webviews.selectedId] : []
    webviews.activePane = 0
    webviews.resize()
  },
  openSidePanel: function (tabId) {
    const tab = tabs.get(tabId)
    if (!tab || !/^https?:\/\//i.test(tab.url || '')) {
      return false
    }

    if (webviews.paneIds.length === 2) {
      webviews.closeSplitView()
    }

    if (webviews.sidePanel.open && webviews.sidePanel.private === tab.private) {
      webviews.sidePanel.collapsed = false
      webviews.update(webviews.sidePanel.id, urlParser.parse(tab.url))
      webviews.resize()
      return true
    }

    if (webviews.sidePanel.open) {
      webviews.closeSidePanel()
    }

    webviews.sidePanel.open = true
    webviews.sidePanel.mobile = false
    webviews.sidePanel.private = tab.private === true
    webviews.sidePanel.collapsed = false
    const toolbar = document.getElementById('side-panel-toolbar')
    toolbar.hidden = false
    webviews.updateSidePanelToolbar()

    ipc.send('createView', {
      id: webviews.sidePanel.id,
      webPreferences: {
        partition: webviews.sidePanel.private ? tabId.toString() : 'persist:webcontent'
      },
      boundsString: JSON.stringify(webviews.getViewBoundsForId(webviews.sidePanel.id)),
      events: []
    })
    ipc.send('setViews', {
      views: webviews.getVisibleViewBounds(),
      focusedId: webviews.selectedId,
      focus: false
    })
    ipc.send('loadURLInView', {
      id: webviews.sidePanel.id,
      url: urlParser.parse(tab.url)
    })
    return true
  },
  closeSidePanel: function () {
    if (!webviews.sidePanel.open) {
      return
    }

    webviews.sidePanel.open = false
    document.getElementById('side-panel-toolbar').hidden = true
    ipc.send('destroyView', webviews.sidePanel.id)
    webviews.resize()
  },
  toggleSidePanelUserAgent: function () {
    if (!webviews.sidePanel.open) {
      return
    }

    webviews.sidePanel.mobile = !webviews.sidePanel.mobile
    webviews.updateSidePanelToolbar()
    ipc.send('setSidePanelUserAgent', {
      id: webviews.sidePanel.id,
      mobile: webviews.sidePanel.mobile
    })
  },
  toggleSidePanelPosition: function () {
    if (!webviews.sidePanel.open) {
      return
    }

    webviews.sidePanel.position = webviews.sidePanel.position === 'right' ? 'left' : 'right'
    webviews.updateSidePanelToolbar()
    webviews.resize()
  },
  toggleSidePanelCollapsed: function () {
    if (!webviews.sidePanel.open) {
      return
    }

    webviews.sidePanel.collapsed = !webviews.sidePanel.collapsed
    webviews.updateSidePanelToolbar()
    webviews.resize()
  },
  updateSidePanelToolbar: function () {
    const toolbar = document.getElementById('side-panel-toolbar')
    const toggleButton = document.getElementById('side-panel-user-agent-toggle')
    const positionButton = document.getElementById('side-panel-position-toggle')
    const collapseButton = document.getElementById('side-panel-collapse')
    const closeButton = document.getElementById('side-panel-close')
    const bounds = webviews.getFullViewBounds()
    const isFullscreen = webviews.viewFullscreenMap[webviews.selectedId]
    const panelWidth = webviews.getSidePanelVisibleWidth()
    const panelX = webviews.sidePanel.position === 'left'
      ? bounds.x
      : bounds.x + bounds.width - panelWidth

    toolbar.hidden = !webviews.sidePanel.open || isFullscreen
    toolbar.classList.toggle('collapsed', webviews.sidePanel.collapsed)
    const resizer = document.getElementById('side-panel-resizer')
    resizer.hidden = toolbar.hidden || webviews.sidePanel.collapsed
    if (toolbar.hidden) {
      return
    }

    toolbar.style.top = bounds.y + 'px'
    toolbar.style.left = panelX + 'px'
    toolbar.style.right = 'auto'
    toolbar.style.width = panelWidth + 'px'
    resizer.style.top = bounds.y + 'px'
    resizer.style.height = bounds.height + 'px'
    resizer.style.left = (webviews.sidePanel.position === 'left' ? panelX + panelWidth : panelX - 6) + 'px'
    const widthLimits = webviews.getSidePanelWidthLimits()
    resizer.setAttribute('aria-label', l('sidePanelResize'))
    resizer.setAttribute('aria-valuemin', widthLimits.minWidth)
    resizer.setAttribute('aria-valuemax', widthLimits.maxWidth)
    resizer.setAttribute('aria-valuenow', webviews.getSidePanelWidth())
    toggleButton.textContent = l(webviews.sidePanel.mobile ? 'sidePanelMobile' : 'sidePanelDesktop')
    toggleButton.title = l(webviews.sidePanel.mobile ? 'sidePanelSwitchToDesktop' : 'sidePanelSwitchToMobile')
    toggleButton.setAttribute('aria-label', toggleButton.title)
    toggleButton.setAttribute('aria-pressed', webviews.sidePanel.mobile)
    positionButton.classList.remove('carbon:align-horizontal-left', 'carbon:align-horizontal-right')
    positionButton.classList.add(webviews.sidePanel.position === 'right' ? 'carbon:align-horizontal-left' : 'carbon:align-horizontal-right')
    positionButton.title = l(webviews.sidePanel.position === 'right' ? 'sidePanelMoveToLeft' : 'sidePanelMoveToRight')
    positionButton.setAttribute('aria-label', positionButton.title)
    collapseButton.classList.remove('carbon:chevron-left', 'carbon:chevron-right')
    collapseButton.classList.add(webviews.sidePanel.collapsed
      ? (webviews.sidePanel.position === 'left' ? 'carbon:chevron-right' : 'carbon:chevron-left')
      : (webviews.sidePanel.position === 'left' ? 'carbon:chevron-left' : 'carbon:chevron-right'))
    collapseButton.title = l(webviews.sidePanel.collapsed ? 'sidePanelExpand' : 'sidePanelCollapse')
    collapseButton.setAttribute('aria-label', collapseButton.title)
    closeButton.title = l('sidePanelClose')
    closeButton.setAttribute('aria-label', closeButton.title)
  },
  resetPaneLayout: function () {
    webviews.paneIds = []
    webviews.activePane = 0
  },
  update: function (id, url) {
    ipc.send('loadURLInView', { id: id, url: urlParser.parse(url) })
  },
  destroy: function (id) {
    webviews.emitEvent('view-hidden', id)

    if (webviews.paneIds.includes(id) && id !== webviews.selectedId) {
      webviews.closeSplitView()
    }

    if (webviews.hasViewForTab(id)) {
      tasks.getTaskContainingTab(id).tabs.update(id, {
        hasWebContents: false
      })
    }
    //we may be destroying a view for which the tab object no longer exists, so this message should be sent unconditionally
    ipc.send('destroyView', id)

    delete webviews.viewFullscreenMap[id]
    if (webviews.selectedId === id) {
      webviews.selectedId = null
    }
  },
  requestPlaceholder: function (reason) {
    if (reason && !webviews.placeholderRequests.includes(reason)) {
      webviews.placeholderRequests.push(reason)
    }
    if (webviews.placeholderRequests.length >= 1) {
      // create a new placeholder

      var associatedTab = tasks.getTaskContainingTab(webviews.selectedId).tabs.get(webviews.selectedId)
      var img = associatedTab.previewImage
      if (img) {
        placeholderImg.src = img
        placeholderImg.hidden = false
      } else if (associatedTab && associatedTab.url) {
        captureCurrentTab({ forceCapture: true })
      } else {
        placeholderImg.hidden = true
      }
    }
    setTimeout(function () {
      // wait to make sure the image is visible before the view is hidden
      // make sure the placeholder was not removed between when the timeout was created and when it occurs
      if (webviews.placeholderRequests.length > 0) {
        ipc.send('hideCurrentView')
        webviews.emitEvent('view-hidden', webviews.selectedId)
      }
    }, 0)
  },
  hidePlaceholder: function (reason) {
    if (webviews.placeholderRequests.includes(reason)) {
      webviews.placeholderRequests.splice(webviews.placeholderRequests.indexOf(reason), 1)
    }

    if (webviews.placeholderRequests.length === 0) {
      // multiple things can request a placeholder at the same time, but we should only show the view again if nothing requires a placeholder anymore
      if (webviews.hasViewForTab(webviews.selectedId)) {
        ipc.send('setViews', {
          views: webviews.getVisibleViewBounds(),
          focusedId: webviews.selectedId,
          focus: true
        })
        webviews.emitEvent('view-shown', webviews.selectedId)
      }
      // wait for the view to be visible before removing the placeholder
      setTimeout(function () {
        if (webviews.placeholderRequests.length === 0) { // make sure the placeholder hasn't been re-enabled
          placeholderImg.hidden = true
        }
      }, 400)
    }
  },
  releaseFocus: function () {
    ipc.send('focusMainWebContents')
  },
  focus: function () {
    if (webviews.selectedId) {
      ipc.send('focusView', webviews.selectedId)
    }
  },
  resize: function () {
    if (!webviews.selectedId || webviews.placeholderRequests.length > 0) {
      return
    }
    webviews.updateSidePanelToolbar()
    ipc.send('setViews', {
      views: webviews.getVisibleViewBounds(),
      focusedId: webviews.selectedId,
      focus: false
    })
  },
  goBackIgnoringRedirects: async function (id) {
    const navHistory = await webviews.getNavigationHistory(id)
    // If the current page is an internal page resulting from a redirect (error pages or reader mode), go back two pages

    var url = navHistory.entries[navHistory.activeIndex].url

    if (urlParser.isInternalURL(url) && navHistory.activeIndex > 1 && navHistory.entries[navHistory.activeIndex - 1].url === urlParser.getSourceURL(url)) {
      webviews.callAsync(id, 'canGoToOffset', -2, function (err, result) {
        if (!err && result === true) {
          webviews.callAsync(id, 'goToOffset', -2)
        } else {
          webviews.callAsync(id, 'goBack')
        }
      })
    } else {
      webviews.callAsync(id, 'goBack')
    }
  },
  /*
  Can be called as
  callAsync(id, method, args, callback) -> invokes method with args, runs callback with (err, result)
  callAsync(id, method, callback) -> invokes method with no args, runs callback with (err, result)
  callAsync(id, property, value, callback) -> sets property to value
  callAsync(id, property, callback) -> reads property, runs callback with (err, result)
   */
  callAsync: function (id, method, argsOrCallback, callback) {
    var args = argsOrCallback
    var cb = callback
    if (argsOrCallback instanceof Function && !cb) {
      args = []
      cb = argsOrCallback
    }
    if (!(args instanceof Array)) {
      args = [args]
    }
    if (cb) {
      var callId = Math.random()
      webviews.asyncCallbacks[callId] = cb
    }
    ipc.send('callViewMethod', { id: id, callId: callId, method: method, args: args })
  },
  getNavigationHistory: function (id) {
    return ipc.invoke('getNavigationHistory', id)
  }
}

document.getElementById('side-panel-user-agent-toggle').addEventListener('click', function () {
  webviews.toggleSidePanelUserAgent()
})

document.getElementById('side-panel-position-toggle').addEventListener('click', function () {
  webviews.toggleSidePanelPosition()
})

document.getElementById('side-panel-collapse').addEventListener('click', function () {
  webviews.toggleSidePanelCollapsed()
})

document.getElementById('side-panel-close').addEventListener('click', function () {
  webviews.closeSidePanel()
})

const sidePanelResizer = document.getElementById('side-panel-resizer')
let sidePanelResizePointerId = null
let sidePanelResizeStartX = 0
let sidePanelResizeStartWidth = 0

sidePanelResizer.addEventListener('pointerdown', function (event) {
  if (event.button !== 0 || !webviews.sidePanel.open || webviews.sidePanel.collapsed) {
    return
  }

  event.preventDefault()
  sidePanelResizePointerId = event.pointerId
  sidePanelResizeStartX = event.clientX
  sidePanelResizeStartWidth = webviews.getSidePanelWidth()
  sidePanelResizer.setPointerCapture(event.pointerId)
  sidePanelResizer.classList.add('resizing')
  document.body.style.cursor = 'col-resize'
})

sidePanelResizer.addEventListener('pointermove', function (event) {
  if (event.pointerId !== sidePanelResizePointerId) {
    return
  }

  const direction = webviews.sidePanel.position === 'right' ? -1 : 1
  webviews.sidePanel.width = sidePanelResizeStartWidth + (event.clientX - sidePanelResizeStartX) * direction
  webviews.resize()
})

function finishSidePanelResize (event) {
  if (event.pointerId !== sidePanelResizePointerId) {
    return
  }

  sidePanelResizePointerId = null
  sidePanelResizer.classList.remove('resizing')
  document.body.style.cursor = ''
}

sidePanelResizer.addEventListener('pointerup', finishSidePanelResize)
sidePanelResizer.addEventListener('pointercancel', finishSidePanelResize)
sidePanelResizer.addEventListener('keydown', function (event) {
  if (!webviews.sidePanel.open || webviews.sidePanel.collapsed || !['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    return
  }

  event.preventDefault()
  const keyDirection = event.key === 'ArrowRight' ? 1 : -1
  const panelDirection = webviews.sidePanel.position === 'right' ? -1 : 1
  webviews.sidePanel.width = webviews.getSidePanelWidth() + keyDirection * panelDirection * 24
  webviews.resize()
})

window.addEventListener('resize', throttle(function () {
  if (webviews.placeholderRequests.length > 0) {
    // can't set view bounds if the view is hidden
    return
  }
  webviews.resize()
}, 75))

// leave HTML fullscreen when leaving window fullscreen
ipc.on('leave-full-screen', function () {
  // electron normally does this automatically (https://github.com/electron/electron/pull/13090/files), but it doesn't work for BrowserViews
  for (var view in webviews.viewFullscreenMap) {
    if (webviews.viewFullscreenMap[view]) {
      webviews.callAsync(view, 'executeJavaScript', 'document.exitFullscreen()')
    }
  }
})

webviews.bindEvent('enter-html-full-screen', function (tabId) {
  webviews.viewFullscreenMap[tabId] = true
  webviews.resize()
})

webviews.bindEvent('leave-html-full-screen', function (tabId) {
  webviews.viewFullscreenMap[tabId] = false
  webviews.resize()
})

ipc.on('maximize', function () {
  windowIsMaximized = true
  webviews.resize()
})

ipc.on('unmaximize', function () {
  windowIsMaximized = false
  webviews.resize()
})

ipc.on('enter-full-screen', function () {
  windowIsFullscreen = true
  webviews.resize()
})

ipc.on('leave-full-screen', function () {
  windowIsFullscreen = false
  webviews.resize()
})

webviews.bindEvent('did-start-navigation', onNavigate)
webviews.bindEvent('will-redirect', onNavigate)
webviews.bindEvent('did-navigate', function (tabId, url, httpResponseCode, httpStatusText) {
  onPageURLChange(tabId, url)
})

webviews.bindEvent('did-finish-load', onPageLoad)

webviews.bindEvent('page-title-updated', function (tabId, title, explicitSet) {
  tabs.update(tabId, {
    title: title
  })
})

webviews.bindEvent('did-fail-load', function (tabId, errorCode, errorDesc, validatedURL, isMainFrame) {
  if (errorCode && errorCode !== -3 && isMainFrame && validatedURL) {
    webviews.update(tabId, webviews.internalPages.error + '?ec=' + encodeURIComponent(errorCode) + '&url=' + encodeURIComponent(validatedURL))
  }
})

webviews.bindEvent('crashed', function (tabId, isKilled) {
  var url = tabs.get(tabId).url

  tabs.update(tabId, {
    url: webviews.internalPages.error + '?ec=crash&url=' + encodeURIComponent(url)
  })

  // the existing process has crashed, so we can't reuse it
  webviews.destroy(tabId)
  webviews.add(tabId)

  if (tabId === tabs.getSelected()) {
    webviews.setSelected(tabId)
  }
})

webviews.bindIPC('getSettingsData', function (tabId, args) {
  if (!urlParser.isInternalURL(tabs.get(tabId).url)) {
    throw new Error()
  }
  webviews.callAsync(tabId, 'send', ['receiveSettingsData', settings.list])
})
webviews.bindIPC('setSetting', function (tabId, args) {
  if (!urlParser.isInternalURL(tabs.get(tabId).url)) {
    throw new Error()
  }
  settings.set(args[0].key, args[0].value)
})

settings.listen(function () {
  tasks.forEach(function (task) {
    task.tabs.forEach(function (tab) {
      if (tab.url.startsWith('min://')) {
        try {
          webviews.callAsync(tab.id, 'send', ['receiveSettingsData', settings.list])
        } catch (e) {
          // webview might not actually exist
        }
      }
    })
  })
})

webviews.bindIPC('scroll-position-change', function (tabId, args) {
  tabs.update(tabId, {
    scrollPosition: args[0]
  })
})

webviews.bindIPC('downloadFile', function (tabId, args) {
  if (tabs.get(tabId).url.startsWith('min://')) {
    webviews.callAsync(tabId, 'downloadURL', [args[0]])
  }
})

ipc.on('view-event', function (e, args) {
  webviews.emitEvent(args.event, args.tabId, args.args)
})

ipc.on('async-call-result', function (e, args) {
  webviews.asyncCallbacks[args.callId](args.error, args.result)
  delete webviews.asyncCallbacks[args.callId]
})

ipc.on('view-ipc', function (e, args) {
  if (!webviews.hasViewForTab(args.id)) {
    // the view could have been destroyed between when the event was occured and when it was recieved in the UI process, see https://github.com/minbrowser/min/issues/604#issuecomment-419653437
    return
  }
  webviews.IPCEvents.forEach(function (item) {
    if (item.name === args.name) {
      item.fn(args.id, [args.data], args.frameId, args.frameURL)
    }
  })
})

setInterval(function () {
  captureCurrentTab()
}, 15000)

ipc.on('captureData', function (e, data) {
  tabs.update(data.id, { previewImage: data.url })
  if (data.id === webviews.selectedId && webviews.placeholderRequests.length > 0) {
    placeholderImg.src = data.url
    placeholderImg.hidden = false
  }
})

/* focus the view when the window is focused */

ipc.on('windowFocus', function () {
  if (webviews.placeholderRequests.length === 0 && document.activeElement.tagName !== 'INPUT') {
    webviews.focus()
  }
})

module.exports = webviews

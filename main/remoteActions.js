/*
Wraps APIs that are only available in the main process in IPC messages, so that the BrowserWindow can use them
*/

const cleanExceptions = require('./js/util/cleanExceptions.js')
const cleanDataExceptionsFilePath = require('path').join(app.getPath('userData'), 'cleanDataExceptions.json')

ipc.handle('startFileDrag', function (e, path) {
  app.getFileIcon(path, {}).then(function (icon) {
    e.sender.startDrag({
      file: path,
      icon: icon
    })
  })
})

function showFocusModeDialog1() {
  dialog.showMessageBox({
    type: 'info',
    buttons: [l('closeDialog')],
    message: l('isFocusMode'),
    detail: l('focusModeExplanation1') + ' ' + l('focusModeExplanation2')
  })
}

function showFocusModeDialog2() {
  dialog.showMessageBox({
    type: 'info',
    buttons: [l('closeDialog')],
    message: l('isFocusMode'),
    detail: l('focusModeExplanation2')
  })
}

ipc.handle('showFocusModeDialog2', showFocusModeDialog2)

ipc.handle('showOpenDialog', async function (e, options) {
  const result = await dialog.showOpenDialog(windows.windowFromContents(e.sender).win, options)
  return result.filePaths
})

ipc.handle('showSaveDialog', async function (e, options) {
  const result = await dialog.showSaveDialog(windows.windowFromContents(e.sender).win, options)
  return result.filePath
})

ipc.handle('addWordToSpellCheckerDictionary', function (e, word) {
  session.fromPartition('persist:webcontent').addWordToSpellCheckerDictionary(word)
})

ipc.handle('clearStorageData', function () {
  return session.fromPartition('persist:webcontent').clearStorageData()
  /* It's important not to delete data from file:// from the default partition, since that would also remove internal browser data (such as bookmarks). However, HTTP data does need to be cleared, as there can be leftover data from loading external resources in the browser UI */
    .then(function () {
      return session.defaultSession.clearStorageData({ origin: 'http://' })
    })
    .then(function () {
      return session.defaultSession.clearStorageData({ origin: 'https://' })
    })
    .then(function () {
      return session.fromPartition('persist:webcontent').clearCache()
    })
    .then(function () {
      return session.fromPartition('persist:webcontent').clearHostResolverCache()
    })
    .then(function () {
      return session.fromPartition('persist:webcontent').clearAuthCache()
    })
    .then(function () {
      return session.defaultSession.clearCache()
    })
    .then(function () {
      return session.defaultSession.clearHostResolverCache()
    })
    .then(function () {
      return session.defaultSession.clearAuthCache()
    })
})

function normalizeCleanDataExceptionDomain (value) {
  const parsed = typeof value === 'string' && cleanExceptions.parseException(value)
  return parsed && parsed.type === 'domain' ? parsed.value : null
}

function saveCleanDataExceptionDomains (domains) {
  require('write-file-atomic').sync(cleanDataExceptionsFilePath, JSON.stringify(domains, null, 2) + '\n', {})
}

function readCleanDataExceptionDomains () {
  let fileContents
  try {
    fileContents = fs.readFileSync(cleanDataExceptionsFilePath, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }

    const legacyOptions = settings.get('clearDataOnExit') || {}
    const migratedDomains = (Array.isArray(legacyOptions.exceptions) ? legacyOptions.exceptions : [])
      .map(function (exception) {
        const parsed = typeof exception === 'string' && cleanExceptions.parseException(exception)
        if (!parsed) {
          return null
        }
        return parsed.type === 'domain'
          ? parsed.value
          : cleanExceptions.getBaseDomain(new URL(parsed.value).hostname)
      })
      .filter(Boolean)
    const domains = [...new Set(migratedDomains)]
    saveCleanDataExceptionDomains(domains)
    return domains
  }

  const parsed = JSON.parse(fileContents)
  if (!Array.isArray(parsed)) {
    throw new Error('cleanDataExceptions.json must contain a JSON array of base domains')
  }

  const domains = parsed.map(normalizeCleanDataExceptionDomain)
  if (domains.some(domain => !domain)) {
    throw new Error('cleanDataExceptions.json contains an invalid base domain')
  }
  return [...new Set(domains)]
}

ipc.handle('openCleanDataExceptionsFile', async function () {
  if (!fs.existsSync(cleanDataExceptionsFilePath)) {
    readCleanDataExceptionDomains()
  }
  return shell.openPath(cleanDataExceptionsFilePath)
})

ipc.handle('addCleanDataException', function (e, value) {
  const domain = normalizeCleanDataExceptionDomain(value)
  if (!domain) {
    throw new Error('invalid base domain')
  }

  const domains = readCleanDataExceptionDomains()
  if (domains.includes(domain)) {
    return false
  }

  domains.push(domain)
  saveCleanDataExceptionDomains(domains)
  return true
})

function getExceptionHost (exception) {
  return normalizeCleanDataExceptionDomain(exception)
}

function hostMatchesException (hostname, exception) {
  const host = hostname.toLowerCase().replace(/^\./, '')
  const exceptionHost = getExceptionHost(exception)
  if (!exceptionHost) {
    return false
  }
  return host === exceptionHost || host.endsWith('.' + exceptionHost)
}

async function getCleanExceptionOrigins (exceptions, contentSession) {
  const excludedOrigins = new Set()
  const knownOrigins = new Set()
  if (exceptions.length === 0) {
    return {
      excludedOrigins: [],
      knownOrigins: []
    }
  }

  const addHostOrigins = function (host, origins) {
    if (host) {
      origins.add('http://' + host)
      origins.add('https://' + host)
    }
  }

  exceptions.forEach(exception => addHostOrigins(getExceptionHost(exception), excludedOrigins))

  if (!placesWindowReady) {
    await new Promise(resolve => placesWindow.webContents.once('did-finish-load', resolve))
  }
  const historyURLs = await placesWindow.webContents.executeJavaScript('window.getBrowsingHistoryURLs()')
  historyURLs.forEach(function (value) {
    try {
      const url = new URL(value)
      if (['http:', 'https:'].includes(url.protocol)) {
        knownOrigins.add(url.origin)
        if (exceptions.some(exception => hostMatchesException(url.hostname, exception))) {
          excludedOrigins.add(url.origin)
        }
      }
    } catch (e) {}
  })

  const cookies = await contentSession.cookies.get({})
  cookies.forEach(function (cookie) {
    const host = cookie.domain.replace(/^\./, '')
    addHostOrigins(host, knownOrigins)
    if (exceptions.some(exception => hostMatchesException(host, exception))) {
      addHostOrigins(host, excludedOrigins)
    }
  })
  return {
    excludedOrigins: Array.from(excludedOrigins),
    knownOrigins: Array.from(knownOrigins)
  }
}

async function clearSiteDataOnExit () {
  const exceptions = readCleanDataExceptionDomains()
  const dataTypes = [
    'backgroundFetch',
    'cache',
    'cookies',
    'fileSystems',
    'indexedDB',
    'localStorage',
    'serviceWorkers',
    'webSQL'
  ]

  const contentSession = session.fromPartition('persist:webcontent')
  const { excludedOrigins, knownOrigins } = await getCleanExceptionOrigins(exceptions, contentSession)
  await contentSession.clearData({ dataTypes, excludeOrigins: excludedOrigins })
  await session.defaultSession.clearData({ dataTypes: ['cache'], excludeOrigins: excludedOrigins })

  if (exceptions.length === 0) {
    await contentSession.clearStorageData({ storages: ['cachestorage'] })
  } else {
    const cacheStorageOrigins = knownOrigins.filter(origin => !excludedOrigins.includes(origin))
    await Promise.all(cacheStorageOrigins.map(origin => {
      return contentSession.clearStorageData({ origin, storages: ['cachestorage'] })
    }))
  }
}

let clearOnExitInProgress = false
let clearOnExitComplete = false

app.on('before-quit', function (event) {
  const shouldClear = settings.get('clearSiteDataOnExit') === true
  if (!shouldClear || clearOnExitComplete) {
    return
  }

  event.preventDefault()
  if (clearOnExitInProgress) {
    return
  }

  clearOnExitInProgress = true
  const openWindows = windows.getAll()
  const windowsClosed = Promise.all(openWindows.map(function (window) {
    if (window.isDestroyed()) {
      return Promise.resolve()
    }
    return new Promise(resolve => window.once('closed', resolve))
  }))
  let closeWaitTimedOut = false
  const closeWaitTimeout = setTimeout(function () {
    if (openWindows.some(window => !window.isDestroyed())) {
      closeWaitTimedOut = true
      clearOnExitInProgress = false
      console.warn('data cleanup on exit was canceled because a browser window did not close')
    }
  }, 30000)

  openWindows.forEach(window => window.close())

  windowsClosed
    .then(function () {
      clearTimeout(closeWaitTimeout)
      if (!closeWaitTimedOut) {
        return clearSiteDataOnExit()
      }
    })
    .catch(function (error) {
      console.error('failed to clear site data on exit', error)
    })
    .then(function () {
      clearTimeout(closeWaitTimeout)
      if (closeWaitTimedOut) {
        return
      }
      clearOnExitComplete = true
      clearOnExitInProgress = false
      app.quit()
    })
})

/* window actions */

ipc.handle('minimize', function (e) {
  windows.windowFromContents(e.sender).win.minimize()
  // workaround for https://github.com/minbrowser/min/issues/1662
  e.sender.send('minimize')
})

ipc.handle('maximize', function (e) {
  windows.windowFromContents(e.sender).win.maximize()
  // workaround for https://github.com/minbrowser/min/issues/1662
  e.sender.send('maximize')
})

ipc.handle('unmaximize', function (e) {
  windows.windowFromContents(e.sender).win.unmaximize()
  // workaround for https://github.com/minbrowser/min/issues/1662
  e.sender.send('unmaximize')
})

ipc.handle('close', function (e) {
  windows.windowFromContents(e.sender).win.close()
})

ipc.handle('setFullScreen', function (e, fullScreen) {
  windows.windowFromContents(e.sender).win.setFullScreen(e, fullScreen)
})

//workaround for https://github.com/electron/electron/issues/38540
ipc.handle('showItemInFolder', function (e, path) {
  shell.showItemInFolder(path)
})

ipc.on('newWindow', function (e, customArgs) {
  createWindow(customArgs)
})

ipc.handle('clipboardReadText', function() {
  return clipboard.readText()
})

ipc.on('clipboardWriteItem', function(e, data) {
  clipboard.write([new ClipboardItem(data)])
    .catch(e => console.log(e))
})

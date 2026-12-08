/* implements userscript support */

var path = require('path')
var chokidar = require('chokidar')
var writeFileAtomic = require('write-file-atomic')

var webviews = require('webviews.js')
var settings = require('util/settings/settings.js')
var bangsPlugin = require('searchbar/bangsPlugin.js')
var tabEditor = require('navbar/tabEditor.js')
var searchbarPlugins = require('searchbar/searchbarPlugins.js')
var urlParser = require('util/urlParser.js')
var downloadManager = require('downloadManager.js')

var statistics = require('js/statistics.js')

const maxUserscriptSize = 5 * 1024 * 1024

function parseTampermonkeyFeatures (content) {
  var parsedFeatures = {}
  var foundFeatures = false

  var lines = content.split('\n')

  var isInFeatures = false
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '// ==UserScript==') {
      isInFeatures = true
      continue
    }
    if (lines[i].trim() === '// ==/UserScript==') {
      isInFeatures = false
      break
    }
    if (isInFeatures && lines[i].trim().startsWith('//')) {
      var featureMatch = lines[i].match(/^\s*\/\/\s*@([^\s]+)(?:\s+(.*))?$/)
      if (!featureMatch) {
        continue
      }

      foundFeatures = true
      var featureName = featureMatch[1]
      var featureValue = (featureMatch[2] || '').trim()
      featureName = featureName.replace('@', '')

      // special case: find the localized name for the current locale
      if (featureName.startsWith('name:') && featureName.split(':')[1].substring(0, 2) === navigator.language.substring(0, 2)) {
        featureName = 'name:local'
      }
      if (parsedFeatures[featureName]) {
        parsedFeatures[featureName].push(featureValue)
      } else {
        parsedFeatures[featureName] = [featureValue]
      }
    }
  }
  if (foundFeatures) {
    return parsedFeatures
  } else {
    return null
  }
}

function getInstallFilename (sourceUrl, suggestedFilename) {
  var filename = suggestedFilename
  if (!filename && sourceUrl) {
    try {
      filename = new URL(sourceUrl).pathname.split('/').pop()
    } catch (e) {}
  }

  filename = path.basename(filename || 'userscript.user.js')
    .replace(/[<>:"/\\|?*]/g, '_')
    .split('')
    .filter(character => character.charCodeAt(0) >= 32)
    .join('')
    .replace(/[. ]+$/g, '')
    .replace(/^\.+/g, '')

  if (!filename) {
    filename = 'userscript.user.js'
  } else if (!/\.js$/i.test(filename)) {
    filename += '.js'
  }

  return filename
}

// checks if a URL matches a wildcard pattern
function urlMatchesPattern (url, pattern) {
  if (typeof url !== 'string' || typeof pattern !== 'string') {
    return false
  }
  if (pattern === '<all_urls>') {
    return /^(https?|file|ftp):\/\//i.test(url)
  }

  var patterns = [pattern]
  if (pattern.includes('://*.')) {
    patterns.push(pattern.replace('://*.', '://'))
  }

  return patterns.some(function (pattern) {
    var expression = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
    return new RegExp('^' + expression + '$').test(url)
  })
}

const userscripts = {
  scriptDir: path.join(window.globalArgs['user-data-path'], 'userscripts'),
  scripts: [], // {options: {}, content}
  loadGeneration: 0,
  errorTooltipTimeout: null,
  showDirectory: function () {
    electron.shell.openPath(userscripts.scriptDir)
  },
  ensureDirectoryExists: function () {
    fs.access(userscripts.scriptDir, fs.constants.R_OK, function (err) {
      if (err) {
        fs.mkdir(userscripts.scriptDir, function (err) {
          if (err) {
            console.warn('failed to create userscripts directory', err)
          }
        })
      }
    })
  },
  installScript: function (content, sourceUrl, suggestedFilename, downloadPath, showInvalidMessage) {
    if (typeof content !== 'string' || content.length > maxUserscriptSize) {
      if (showInvalidMessage) {
        alert(l('userscriptInstallInvalid'))
      }
      return
    }

    var lines = content.split(/\r?\n/)
    var hasHeader = lines.some(line => line.trim() === '// ==UserScript==')
    var hasHeaderEnd = lines.some(line => line.trim() === '// ==/UserScript==')
    var features = hasHeader && hasHeaderEnd ? parseTampermonkeyFeatures(content) : null
    if (!features) {
      if (showInvalidMessage) {
        alert(l('userscriptInstallInvalid'))
      }
      return
    }

    var name = (features['name:local'] || features.name || [getInstallFilename(sourceUrl, suggestedFilename)])[0]
    var filename = getInstallFilename(sourceUrl, suggestedFilename)
    var destination = path.join(userscripts.scriptDir, filename)
    var matches = features.match || features.include || []
    var matchDescription = matches.length > 0 ? matches.join(', ') : l('userscriptInstallAllSites')

    fs.access(destination, fs.constants.F_OK, function (accessError) {
      var confirmation = l('userscriptInstallConfirmation')
        .replace('%s', name)
        .replace('%s', sourceUrl || l('userscriptInstallUnknownSource'))
        .replace('%s', matchDescription)

      if (!accessError) {
        confirmation += '\n\n' + l('userscriptInstallReplace')
      }

      if (!confirm(confirmation)) {
        return
      }

      fs.mkdir(userscripts.scriptDir, { recursive: true }, function (mkdirError) {
        if (mkdirError) {
          console.warn('failed to create userscripts directory', mkdirError)
          alert(l('userscriptInstallFailed'))
          return
        }

        writeFileAtomic(destination, content, { encoding: 'utf-8' }, function (writeError) {
          if (writeError) {
            console.warn('failed to install userscript', writeError)
            alert(l('userscriptInstallFailed'))
            return
          }

          if (settings.get('userscriptsEnabled') === true) {
            userscripts.loadScripts()
          }

          alert(settings.get('userscriptsEnabled') === true
            ? l('userscriptInstallSuccess').replace('%s', name)
            : l('userscriptInstallSuccessDisabled').replace('%s', name))

          if (downloadPath && path.resolve(downloadPath) !== path.resolve(destination)) {
            fs.unlink(downloadPath, function (unlinkError) {
              if (unlinkError) {
                console.warn('failed to remove installed userscript download', unlinkError)
              }
            })
            downloadManager.removeItem(downloadPath)
          }
        })
      })
    })
  },
  installDownloadedScript: function (data) {
    if (!data || !data.path) {
      return
    }

    fs.stat(data.path, function (statError, fileStats) {
      if (statError || fileStats.size > maxUserscriptSize) {
        return
      }

      fs.readFile(data.path, 'utf-8', function (readError, content) {
        if (!readError) {
          userscripts.installScript(content, data.url, data.name, data.path, false)
        }
      })
    })
  },
  loadScripts: function () {
    if (settings.get('userscriptsEnabled') !== true) {
      userscripts.loadGeneration++
      userscripts.scripts = []
      return
    }

    var generation = ++userscripts.loadGeneration
    userscripts.scripts = []

    fs.readdir(userscripts.scriptDir, function (err, files) {
      if (generation !== userscripts.loadGeneration) {
        return
      }
      if (err) {
        userscripts.ensureDirectoryExists()
        return
      } else if (files.length === 0) {
        return
      }

      // store the scripts in memory
      files.forEach(function (filename) {
        if (/\.js$/i.test(filename)) {
          fs.readFile(path.join(userscripts.scriptDir, filename), 'utf-8', function (err, file) {
            if (generation !== userscripts.loadGeneration) {
              return
            }
            if (err || !file) {
              return
            }

            var domain = filename.replace(/\.js$/i, '')
            if (domain.startsWith('www.')) {
              domain = domain.slice(4)
            }
            if (!domain) {
              return
            }

            var tampermonkeyFeatures = parseTampermonkeyFeatures(file)
            if (tampermonkeyFeatures) {
              var scriptName = tampermonkeyFeatures['name:local'] || tampermonkeyFeatures.name
              if (scriptName) {
                scriptName = scriptName[0]
              } else {
                scriptName = filename
              }
              userscripts.scripts.push({ options: tampermonkeyFeatures, content: file, name: scriptName, filename })
            } else {
              // legacy script
              if (domain === 'global') {
                userscripts.scripts.push({
                  options: {
                    match: ['*']
                  },
                  content: file,
                  name: filename,
                  filename
                })
              } else {
                userscripts.scripts.push({
                  options: {
                    match: ['*://' + domain]
                  },
                  content: file,
                  name: filename,
                  filename
                })
              }
            }
          })
        }
      })
    })
  },
  startDirWatcher: function () {
    userscripts.stopDirWatcher() // destroy any previous instance
    userscripts.watcherInstance = chokidar.watch(userscripts.scriptDir, {
      ignoreInitial: true,
      disableGlobbing: true,
      awaitWriteFinish: {
        stabilityThreshold: 500,
        pollInterval: 100
      }
    })
    userscripts.watcherInstance.on('all', debounce(function () {
      userscripts.loadScripts()
    }, 100))
  },
  stopDirWatcher: function () {
    if (userscripts.watcherInstance) {
      userscripts.watcherInstance.close()
      userscripts.watcherInstance = null
    }
  },
  getMatchingScripts: function (src) {
    return userscripts.scripts.filter(function (script) {
      return (
        (!script.options.match && !script.options.include) ||
        (script.options.match && script.options.match.some(pattern => urlMatchesPattern(src, pattern))) ||
        (script.options.include && script.options.include.some(pattern => urlMatchesPattern(src, pattern)))) &&
        (!script.options.exclude || !script.options.exclude.some(pattern => urlMatchesPattern(src, pattern)))
    })
  },
  runScript: function (tabId, script) {
    if (urlParser.isInternalURL(tabs.get(tabId).url)) {
      return
    }
    webviews.callAsync(tabId, 'executeJavaScript', [script.content, false, null], function (error) {
      if (error) {
        userscripts.showScriptError(script)
        userscripts.logScriptError(tabId, script, error)
      }
    })
  },
  showScriptError: function (script) {
    userscripts.showTooltip(l('userscriptExecutionFailed').replace('%s', script.name || 'unknown'))
  },
  showTooltip: function (message) {
    var tooltip = document.getElementById('userscript-error-tooltip')
    if (!tooltip) {
      tooltip = document.createElement('div')
      tooltip.id = 'userscript-error-tooltip'
      tooltip.setAttribute('role', 'alert')
      document.body.appendChild(tooltip)
    }

    tooltip.textContent = message
    tooltip.classList.add('visible')
    clearTimeout(userscripts.errorTooltipTimeout)
    userscripts.errorTooltipTimeout = setTimeout(function () {
      tooltip.classList.remove('visible')
    }, 5000)
  },
  logScriptError: function (tabId, script, error) {
    var pageOrigin
    try {
      pageOrigin = new URL(tabs.get(tabId).url).origin
    } catch (e) {
      pageOrigin = 'unknown'
    }

    var logEntry = JSON.stringify({
      timestamp: new Date().toISOString(),
      script: script.name || 'unknown',
      origin: pageOrigin,
      error: error.stack || error.message || String(error)
    }) + '\n'

    fs.mkdir(userscripts.scriptDir, { recursive: true }, function (mkdirError) {
      if (mkdirError) {
        console.warn('failed to create userscripts directory for error log', mkdirError)
        return
      }

      fs.appendFile(path.join(userscripts.scriptDir, 'errors.log'), logEntry, 'utf-8', function (writeError) {
        if (writeError) {
          console.warn('failed to write userscript error log', writeError)
        }
      })
    })
  },
  deleteScript: function (script) {
    if (!script.filename || !userscripts.scripts.includes(script)) {
      return
    }

    if (!confirm(l('userscriptDeleteConfirmation').replace('%s', script.name))) {
      return
    }

    fs.unlink(path.join(userscripts.scriptDir, script.filename), function (error) {
      if (error) {
        console.warn('failed to delete userscript', error)
        userscripts.showTooltip(l('userscriptDeleteFailed').replace('%s', script.name))
        return
      }

      userscripts.scripts = userscripts.scripts.filter(activeScript => activeScript !== script)
      userscripts.loadScripts()
      userscripts.showTooltip(l('userscriptDeleteSuccess').replace('%s', script.name))
    })
  },
  onPageLoad: function (tabId) {
    if (userscripts.scripts.length === 0) {
      return
    }

    var src = tabs.get(tabId).url

    userscripts.getMatchingScripts(src).forEach(function (script) {
      // TODO run different types of scripts at the correct time
      if (!script.options['run-at'] || script.options['run-at'].some(i => ['document-start', 'document-body', 'document-end', 'document-idle'].includes(i))) {
        userscripts.runScript(tabId, script)
      }
    })
  },
  initialize: function () {
    ipc.on('userscript-download-complete', function (e, data) {
      userscripts.installDownloadedScript(data)
    })

    statistics.registerGetter('userscriptCount', function () {
      return userscripts.scripts.length
    })

    settings.listen('userscriptsEnabled', function (value) {
      if (value === true) {
        userscripts.loadScripts()
        userscripts.startDirWatcher()
      } else {
        userscripts.loadGeneration++
        userscripts.scripts = []
        userscripts.stopDirWatcher()
      }
    })
    webviews.bindEvent('dom-ready', userscripts.onPageLoad)

    webviews.bindIPC('showUserscriptDirectory', function () {
      userscripts.showDirectory()
    })

    bangsPlugin.registerCustomBang({
      phrase: '!run',
      snippet: l('runUserscript'),
      isAction: false,
      showSuggestions: function (text, input, event) {
        searchbarPlugins.reset('bangs')

        var isFirst = true
        userscripts.scripts.forEach(function (script) {
          if (script.name.toLowerCase().startsWith(text.toLowerCase())) {
            searchbarPlugins.addResult('bangs', {
              title: script.name,
              fakeFocus: isFirst && text,
              click: function () {
                tabEditor.hide()
                userscripts.runScript(tabs.getSelected(), script)
              }
            })
            isFirst = false
          }
        })
      },
      fn: function (text) {
        if (!text) {
          return
        }
        var matchingScript = userscripts.scripts.find(script => script.name.toLowerCase().startsWith(text.toLowerCase()))
        if (matchingScript) {
          userscripts.runScript(tabs.getSelected(), matchingScript)
        }
      }
    })
  }
}

module.exports = userscripts

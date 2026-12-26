/* Handles importing history from other browsers, and exporting history to a CSV file */

const fs = require('fs')
const os = require('os')
const path = require('path')
const papaparse = require('papaparse')

const places = require('places/places.js')
const urlParser = require('util/urlParser.js')

const home = os.homedir()

// The folders where other browsers store their profiles
const browsers = {
  linux: [
    { name: 'Chrome', dir: path.join(home, '.config/google-chrome') },
    { name: 'Chromium', dir: path.join(home, '.config/chromium') },
    { name: 'Chromium', dir: path.join(home, 'snap/chromium/common/chromium') },
    { name: 'Edge', dir: path.join(home, '.config/microsoft-edge') },
    { name: 'Brave', dir: path.join(home, '.config/BraveSoftware/Brave-Browser') },
    { name: 'Vivaldi', dir: path.join(home, '.config/vivaldi') },
    { name: 'Firefox', dir: path.join(home, '.mozilla/firefox') },
    { name: 'Firefox', dir: path.join(home, '.config/mozilla/firefox') },
    { name: 'Firefox', dir: path.join(home, 'snap/firefox/common/.mozilla/firefox') }
  ],
  mac: [
    { name: 'Chrome', dir: path.join(home, 'Library/Application Support/Google/Chrome') },
    { name: 'Chromium', dir: path.join(home, 'Library/Application Support/Chromium') },
    { name: 'Edge', dir: path.join(home, 'Library/Application Support/Microsoft Edge') },
    { name: 'Brave', dir: path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser') },
    { name: 'Vivaldi', dir: path.join(home, 'Library/Application Support/Vivaldi') },
    { name: 'Firefox', dir: path.join(home, 'Library/Application Support/Firefox/Profiles') }
  ],
  windows: [
    { name: 'Chrome', dir: path.join(home, 'AppData/Local/Google/Chrome/User Data') },
    { name: 'Chromium', dir: path.join(home, 'AppData/Local/Chromium/User Data') },
    { name: 'Edge', dir: path.join(home, 'AppData/Local/Microsoft/Edge/User Data') },
    { name: 'Brave', dir: path.join(home, 'AppData/Local/BraveSoftware/Brave-Browser/User Data') },
    { name: 'Vivaldi', dir: path.join(home, 'AppData/Local/Vivaldi/User Data') },
    { name: 'Firefox', dir: path.join(home, 'AppData/Roaming/Mozilla/Firefox/Profiles') }
  ]
}

// How to read each database format. Times are converted to milliseconds inside the query,
// because Chromium's values are too large to be represented as a JS number
const databaseFormats = [
  {
    // Chromium: microseconds since 1601
    table: 'urls',
    query: `SELECT url, title, visit_count AS visitCount, last_visit_time / 1000 - 11644473600000 AS lastVisit
      FROM urls WHERE hidden = 0 AND last_visit_time > 0`
  },
  {
    // Firefox: microseconds since 1970
    table: 'moz_places',
    query: `SELECT url, title, visit_count AS visitCount, last_visit_date / 1000 AS lastVisit
      FROM moz_places WHERE hidden = 0 AND last_visit_date > 0`
  }
]

async function readDatabase (filePath) {
  const { DatabaseSync } = require('node:sqlite')

  // The database is locked while the other browser is running, so read from a copy instead
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'min-history-import-'))
  const tempPath = path.join(tempDir, 'history')

  try {
    await fs.promises.copyFile(filePath, tempPath)
    // recent changes can be in a separate file, which might not exist
    for (const suffix of ['-wal', '-journal']) {
      await fs.promises.copyFile(filePath + suffix, tempPath + suffix).catch(() => {})
    }

    const db = new DatabaseSync(tempPath)
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name)
      const format = databaseFormats.find(f => tables.includes(f.table))
      if (!format) {
        throw new Error('unsupported history database')
      }
      return db.prepare(format.query).all()
    } finally {
      db.close()
    }
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  }
}

async function readCSV (filePath) {
  const data = await fs.promises.readFile(filePath, 'utf-8')
  return papaparse.parse(data, { header: true, skipEmptyLines: true }).data.map(row => ({
    url: row.url,
    title: row.title,
    visitCount: parseInt(row.visitCount),
    lastVisit: Date.parse(row.lastVisit)
  }))
}

async function isDatabase (filePath) {
  const file = await fs.promises.open(filePath)
  try {
    const { buffer } = await file.read(Buffer.alloc(15), 0, 15, 0)
    return buffer.toString() === 'SQLite format 3'
  } finally {
    await file.close()
  }
}

const historyConverter = {
  // returns a list of {name, profile, path} for each history database on this computer
  findDatabases: async function () {
    const results = []
    for (const browser of browsers[window.platformType]) {
      const profiles = await fs.promises.readdir(browser.dir).catch(() => [])
      for (const profile of profiles) {
        const filePath = path.join(browser.dir, profile, browser.name === 'Firefox' ? 'places.sqlite' : 'History')
        if (fs.existsSync(filePath)) {
          results.push({ name: browser.name, profile: profile, path: filePath })
        }
      }
    }
    return results
  },
  // returns the number of pages that were imported
  import: async function (filePath) {
    const items = await isDatabase(filePath) ? await readDatabase(filePath) : await readCSV(filePath)

    return places.importItems(items
      // these are the same pages that places.receiveHistoryData would save
      .filter(item => /^(https?|file):/.test(item.url) && item.url.length <= 5000 && item.lastVisit)
      .map(item => ({
        url: urlParser.removeTextFragment(item.url),
        title: item.title || item.url,
        visitCount: item.visitCount || 1,
        lastVisit: item.lastVisit
      }))
    )
  },
  exportAll: async function () {
    const items = await places.getAllItems()

    return papaparse.unparse({
      fields: ['url', 'title', 'visitCount', 'lastVisit'],
      data: items
        // imported bookmarks that were never opened aren't part of the history
        .filter(item => item.visitCount > 0)
        .sort((a, b) => b.lastVisit - a.lastVisit)
        .map(item => [
          urlParser.getSourceURL(item.url),
          item.title,
          item.visitCount,
          new Date(item.lastVisit).toISOString()
        ])
    })
  }
}

module.exports = historyConverter

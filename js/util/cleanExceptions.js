const publicSuffixes = require('../../ext/publicSuffixes/public_suffix_list.json')

function parseException (value) {
  const entry = value.trim()
  if (!entry) {
    return null
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry) && !/^https?:\/\//i.test(entry)) {
    return null
  }

  if (/^https?:\/\//i.test(entry) || entry.includes('/')) {
    try {
      const url = new URL(/^https?:\/\//i.test(entry) ? entry : 'https://' + entry)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        return null
      }
      url.hash = ''
      return { type: 'url', value: url.href }
    } catch (e) {
      return null
    }
  }

  if (entry.includes(':')) {
    return null
  }

  try {
    const url = new URL('https://' + entry)
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
    if (!hostname || url.pathname !== '/' || url.port || url.search || url.hash || url.username || url.password || isPublicSuffix(hostname)) {
      return null
    }
    return { type: 'domain', value: hostname }
  } catch (e) {
    return null
  }
}

function isPublicSuffix (hostname) {
  return publicSuffixes.some(suffix => hostname === suffix.slice(1))
}

function normalizeExceptions (entries) {
  return [...new Set(entries.map(parseException).filter(Boolean).map(entry => entry.value))]
}

function matchesUrl (url, exceptions, domainOnly) {
  let page
  try {
    page = new URL(url)
  } catch (e) {
    return false
  }

  return exceptions.some(function (value) {
    const entry = parseException(value)
    if (!entry) {
      return false
    }

    if (entry.type === 'domain') {
      return page.hostname === entry.value || page.hostname.endsWith('.' + entry.value)
    }

    if (domainOnly) {
      try {
        return page.hostname === new URL(entry.value).hostname
      } catch (e) {
        return false
      }
    }
    return page.href === entry.value
  })
}

function getBaseDomain (hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return host
  }

  const suffix = publicSuffixes
    .filter(item => host.endsWith(item) || host === item.slice(1))
    .sort((a, b) => b.length - a.length)[0]

  if (!suffix) {
    const labels = host.split('.')
    return labels.length > 1 ? labels.slice(-2).join('.') : host
  }

  const suffixLabels = suffix.slice(1).split('.').length
  const hostLabels = host.split('.')
  return hostLabels.length > suffixLabels
    ? hostLabels.slice(-(suffixLabels + 1)).join('.')
    : host
}

module.exports = {
  getBaseDomain,
  isPublicSuffix,
  matchesUrl,
  normalizeExceptions,
  parseException
}

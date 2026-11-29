import Settings from '@overleaf/settings'
import { URL } from 'node:url'

const { protocol: PROTO, pathname } = new URL(Settings.siteUrl)
const basePath = pathname.replace(/\/+$/, '')

function publicPath(path) {
  return typeof path === 'string' && /^\/(?![/\\])/.test(path)
    ? basePath + path
    : path
}

function getCanonicalURL(req, url) {
  const origin = `${PROTO}//${req.headers.host}`
  url = new URL(url || req.originalUrl, origin)
  if (url.pathname.endsWith('/')) {
    url.pathname = url.pathname.replace(/\/+$/, '')
  }
  url.search = ''
  url.hash = ''
  return url.href
}

function getSafeRedirectPath(value) {
  const baseURL = Settings.siteUrl // base URL is required to construct URL from path
  const url = new URL(value, baseURL)
  let safePath = `${url.pathname}${url.search}${url.hash}`.replace(/^\/+/, '/')
  if (safePath === '/') {
    safePath = undefined
  }
  return safePath
}

function getSafeAdminDomainRedirect(path) {
  return Settings.adminUrl + (getSafeRedirectPath(path) || '/')
}

export default {
  getCanonicalURL,
  publicPath,
  getSafeRedirectPath,
  getSafeAdminDomainRedirect,
  wrapUrlWithProxy(url) {
    // TODO: Consider what to do for Community and Enterprise edition?
    if (!Settings.apis.linkedUrlProxy.url) {
      throw new Error('no linked url proxy configured')
    }
    return `${Settings.apis.linkedUrlProxy.url}?url=${encodeURIComponent(url)}`
  },

  prependHttpIfNeeded(url) {
    if (!url.match('://')) {
      url = `http://${url}`
    }
    return url
  },
}

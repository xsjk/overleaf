import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'

const modulePath = path.join(
  import.meta.dirname,
  '../../../../app/src/Features/Helpers/UrlHelper.mjs'
)

describe('UrlHelper', function () {
  beforeEach(async function (ctx) {
    ctx.settings = {
      apis: { linkedUrlProxy: { url: undefined } },
      siteUrl: 'http://127.0.0.1:3000',
    }

    vi.doMock('@overleaf/settings', () => ({
      default: ctx.settings,
    }))

    ctx.UrlHelper = (await import(modulePath)).default
  })

  it('prefixes app routes on a mounted deployment', async function (ctx) {
    expect(ctx.UrlHelper.publicPath('/project')).to.equal('/project')
    ctx.settings.siteUrl += '/project/'
    vi.resetModules()
    const { publicPath } = (await import(modulePath)).default

    expect(publicPath('/')).to.equal('/project/')
    expect(publicPath('/project?q=1#x')).to.equal('/project/project?q=1#x')
    expect(publicPath('https://example.org')).to.equal('https://example.org')
    expect(publicPath('//example.org')).to.equal('//example.org')
  })

  describe('getSafeRedirectPath', function () {
    it('sanitize redirect path to prevent open redirects', function (ctx) {
      expect(ctx.UrlHelper.getSafeRedirectPath('https://evil.com')).to.be
        .undefined

      expect(ctx.UrlHelper.getSafeRedirectPath('//evil.com')).to.be.undefined

      expect(ctx.UrlHelper.getSafeRedirectPath('//ol.com/evil')).to.equal(
        '/evil'
      )

      expect(ctx.UrlHelper.getSafeRedirectPath('////evil.com')).to.be.undefined

      expect(ctx.UrlHelper.getSafeRedirectPath('%2F%2Fevil.com')).to.equal(
        '/%2F%2Fevil.com'
      )

      expect(
        ctx.UrlHelper.getSafeRedirectPath('http://foo.com//evil.com/bad')
      ).to.equal('/evil.com/bad')

      return expect(ctx.UrlHelper.getSafeRedirectPath('.evil.com')).to.equal(
        '/.evil.com'
      )
    })
  })

  describe('getCanonicalURL', function () {
    it('strips the query string and hash', function (ctx) {
      const req = {
        headers: { host: '127.0.0.1:3000' },
        originalUrl: '/blog/some-post?foo=bar#section',
      }
      expect(ctx.UrlHelper.getCanonicalURL(req)).to.equal(
        'http://127.0.0.1:3000/blog/some-post'
      )
    })

    it('strips a trailing slash', function (ctx) {
      const req = {
        headers: { host: '127.0.0.1:3000' },
        originalUrl: '/blog/some-post/',
      }
      expect(ctx.UrlHelper.getCanonicalURL(req)).to.equal(
        'http://127.0.0.1:3000/blog/some-post'
      )
    })
  })
})

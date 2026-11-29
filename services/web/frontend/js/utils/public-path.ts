import getMeta from '@/utils/meta'

const siteUrl = getMeta('ol-ExposedSettings')?.siteUrl
const basePath = siteUrl ? new URL(siteUrl).pathname.replace(/\/+$/, '') : ''

// App routes start with a single slash. Absolute links already have a destination.
export default function publicPath(path: string): string {
  return /^\/(?![/\\])/.test(path) ? basePath + path : path
}

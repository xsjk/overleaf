import '@/utils/abortsignal-polyfill'
import * as PDFJS from 'pdfjs-dist'
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api'
import publicPath from '@/utils/public-path'

export { PDFJS }

PDFJS.GlobalWorkerOptions.workerPort = new Worker(
  /* webpackChunkName: "pdf-worker" */
  new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url) // NOTE: .mjs extension
)

export const imageResourcesPath = publicPath('/images/pdfjs-dist/')
const cMapUrl = publicPath('/js/pdfjs-dist/cmaps/')
const wasmUrl = publicPath('/js/pdfjs-dist/wasm/')
const iccUrl = publicPath('/js/pdfjs-dist/iccs/')
const standardFontDataUrl = publicPath('/fonts/pdfjs-dist/')

const params = new URLSearchParams(window.location.search)
const disableFontFace = params.get('disable-font-face') === 'true'
const disableStream = process.env.NODE_ENV !== 'test'

export const loadPdfDocumentFromUrl = (
  url: string,
  options: Partial<DocumentInitParameters> = {}
) =>
  PDFJS.getDocument({
    url,
    cMapUrl,
    wasmUrl,
    iccUrl,
    standardFontDataUrl,
    disableFontFace,
    disableAutoFetch: true, // only fetch the data needed for the displayed pages
    disableStream,
    isEvalSupported: false,
    enableXfa: false, // default is false (2021-10-12), but set explicitly to be sure
    ...options,
  })

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import hayroPackage from '@xsjk/hayro/package.json'
import type { PdfDocument } from '@xsjk/hayro'
import debounce from 'lodash/debounce'
import getMeta from '@/utils/meta'
import { debugConsole } from '@/utils/debugging'
import { useProjectContext } from '@/shared/context/project-context'
import { useDetachCompileContext as useCompileContext } from '@/shared/context/detach-compile-context'
import usePersistedState from '@/shared/hooks/use-persisted-state'
import type { PdfScrollPosition } from '@/shared/hooks/use-pdf-scroll-position'
import withErrorBoundary from '@/infrastructure/error-boundary'
import PdfPreviewErrorBoundaryFallback from './pdf-preview-error-boundary-fallback'
import PdfViewerControlsToolbar from './pdf-viewer-controls-toolbar'
import PdfHayroWrapper from '../util/pdf-hayro-wrapper'
import { getPdfCachingMetrics } from '../util/metrics'
import { getZoomScale } from '../util/zoom'

const zoomShortcuts: Record<string, string> = {
  '+': 'zoom-in',
  '=': 'zoom-in',
  '-': 'zoom-out',
  '0': 'page-width',
  '9': 'page-height',
}

async function loadHayro(): Promise<typeof import('@xsjk/hayro')> {
  // Module Workers need the viewer and its assets on the editor's origin.
  const siteUrl = getMeta('ol-ExposedSettings')?.siteUrl
  const basePath = new URL(
    siteUrl || '/',
    window.location.origin
  ).pathname.replace(/\/+$/, '')
  const url = new URL(
    basePath + '/js/libs/hayro/' + hayroPackage.version + '/index.js',
    window.location.origin
  ).href
  return import(/* webpackIgnore: true */ url)
}

function PdfHayroViewer({ url, build }: { url: string; build?: string }) {
  const { projectId } = useProjectContext()
  const { setError, firstRenderDone, highlights, position, setPosition } =
    useCompileContext()
  const [scale, setScale] = usePersistedState(
    'pdf-viewer-scale:' + projectId,
    'page-width'
  )
  const container = useRef<HTMLDivElement>(null)
  const wrapper = useRef<PdfHayroWrapper>()
  const current = useRef({ scale, highlights, position, firstRenderDone })
  const [view, setView] = useState<{
    page: number
    rawScale: number
    totalPages: number
  }>()

  useEffect(() => {
    current.current = { scale, highlights, position, firstRenderDone }
  }, [scale, highlights, position, firstRenderDone])

  useEffect(() => {
    const element = container.current
    if (!element) return
    const controller = new AbortController()
    const { signal } = controller
    let opening: PdfDocument | undefined
    setView(undefined)
    setError(undefined)

    const storePosition = (position: PdfScrollPosition) => {
      if (position) {
        current.current.position = position
        setPosition(position)
      }
    }
    const savePosition = debounce(() => {
      void wrapper.current
        ?.readPosition()
        .then(position => {
          if (!signal.aborted) storePosition(position)
        })
        .catch(debugConsole.error)
    }, 500)
    const dispose = () => {
      controller.abort()
      element.removeEventListener('scroll', savePosition)
      savePosition.cancel()
      wrapper.current?.close()
      wrapper.current = undefined
      opening?.close()
      opening = undefined
    }
    const handleError = (error: unknown) => {
      if (signal.aborted) return
      debugConsole.error(error)
      dispose()
      setView(undefined)
      setError('rendering-error')
    }

    async function load(element: HTMLDivElement) {
      const started = performance.now()
      const download = fetch(url, { signal }).then(async response => {
        if (response.status === 404) return
        if (!response.ok)
          throw new Error('Could not fetch PDF (' + response.status + ')')
        return {
          bytes: await response.arrayBuffer(),
          fetched: performance.now(),
        }
      })
      const [hayro, file] = await Promise.all([loadHayro(), download])
      if (signal.aborted) return
      if (!file) {
        setError('rendering-error-expected')
        return
      }
      const { bytes, fetched } = file
      const pdf = await hayro.openPdf(bytes)
      if (signal.aborted) {
        pdf.close()
        return
      }
      opening = pdf
      const totalPages = pdf.pageCount
      if (!totalPages) throw new Error('The PDF has no pages')

      const saved = current.current.position
      const requestedPage = saved?.page
      const pageIndex = Number.isInteger(requestedPage)
        ? Math.min(totalPages - 1, Math.max(0, requestedPage))
        : 0
      const viewport = await pdf
        .getPage(pageIndex)
        .getViewport({ pixelSize: [1, 1] })
      if (signal.aborted) return
      const viewer = new PdfHayroWrapper(
        element,
        pdf,
        hayro.transformPoint,
        viewport,
        {
          onViewChange: (page, rawScale) => {
            setView(previous =>
              previous?.page === page && previous.rawScale === rawScale
                ? previous
                : { page, rawScale, totalPages }
            )
          },
          onFirstPaint: () =>
            current.current.firstRenderDone?.({
              latencyFetch: Math.ceil(fetched - started),
              latencyRender: Math.ceil(performance.now() - fetched),
              pdfCachingMetrics: getPdfCachingMetrics(),
            }),
          onError: handleError,
        },
        current.current.scale,
        saved?.page === pageIndex ? saved : undefined
      )
      wrapper.current = viewer
      opening = undefined
      element.addEventListener('scroll', savePosition, { passive: true })
      savePosition()
      void viewer
        .showHighlights(current.current.highlights)
        .catch(handleError)
    }

    void load(element).catch(handleError)
    return () => {
      storePosition(wrapper.current?.position)
      dispose()
    }
  }, [url, build, setError, setPosition])

  useEffect(() => {
    wrapper.current?.setZoom(scale)
  }, [scale])

  useEffect(() => {
    void wrapper.current
      ?.showHighlights(highlights)
      .catch(debugConsole.error)
  }, [highlights])

  const setZoom = useCallback(
    (zoom: string) => {
      setScale(
        view && (zoom === 'zoom-in' || zoom === 'zoom-out')
          ? getZoomScale(zoom, view.rawScale)
          : zoom
      )
    },
    [view, setScale]
  )

  return (
    <div className="pdfjs-viewer pdfjs-viewer-outer">
      <div
        className="pdfjs-viewer-inner"
        ref={container}
        role="tabpanel"
        tabIndex={0}
        data-testid="hayro-viewer-inner"
        onKeyDown={event => {
          if (!event.ctrlKey && !event.metaKey) return
          const zoom = zoomShortcuts[event.key]
          if (zoom) {
            event.preventDefault()
            setZoom(zoom)
          }
        }}
      >
        <div className="pdfViewer" />
      </div>
      {view && (
        <PdfViewerControlsToolbar
          requestPresentationMode={() =>
            void container.current
              ?.requestFullscreen()
              .catch(debugConsole.error)
          }
          setZoom={setZoom}
          setPage={page => wrapper.current?.setPage(page)}
          page={view.page}
          totalPages={view.totalPages}
          rawScale={view.rawScale}
          pdfContainer={container.current ?? undefined}
        />
      )}
    </div>
  )
}

export default withErrorBoundary(memo(PdfHayroViewer), () => (
  <PdfPreviewErrorBoundaryFallback type="pdf" />
))

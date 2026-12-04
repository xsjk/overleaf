import type { PageViewport, PdfDocument, Point } from '@xsjk/hayro'
import type { PdfScrollPosition } from '@/shared/hooks/use-pdf-scroll-position'
import browser from '@/features/source-editor/extensions/browser'
import type { HighlightData } from './types'

const PDF_TO_CSS_UNITS = 96 / 72
const PREFETCH_BYTES = 32 * 1024 * 1024
const VIEWPORT_BATCH = 8

type PageView = {
  element: HTMLDivElement
  viewport?: PageViewport
  pending?: Promise<PageViewport>
}

type ViewerEvents = {
  onViewChange: (page: number, zoom: number) => void
  onPosition: (position: PdfScrollPosition) => void
  onFirstPaint: () => void
  onError: (error: unknown) => void
}

type TransformPoint = (typeof import('@xsjk/hayro'))['transformPoint']

export default class PdfHayroWrapper {
  private readonly pages: PageView[]
  private readonly resizeObserver: ResizeObserver
  private readonly painted = new Map<
    number,
    { canvas: HTMLCanvasElement; generation: number }
  >()
  private visible: number[] = []
  private readonly rendering = new Set<{ page: number; generation: number }>()
  private readonly renderSlots = navigator.hardwareConcurrency > 1 ? 2 : 1
  private sizing = false
  private nextViewport = 0
  private prefetched?: { page: number; bitmap: ImageBitmap }
  private currentPage: number
  private fitPage: number
  private rawScale = 0
  private dpr = 0
  private zoom: string
  private generation = 0
  private frame?: number
  private closed = false
  private firstPaint = true
  private initialPosition: PdfScrollPosition
  private highlight?: HighlightData
  private highlightElement?: HTMLDivElement
  private highlightTimeout?: number

  constructor(
    readonly container: HTMLDivElement,
    private readonly pdf: PdfDocument,
    private readonly transformPoint: TransformPoint,
    private readonly initialViewport: PageViewport,
    private readonly events: ViewerEvents,
    zoom: string,
    position: PdfScrollPosition
  ) {
    this.zoom = zoom
    this.initialPosition = position
    this.currentPage = initialViewport.pageIndex
    this.fitPage = this.currentPage
    const fragment = document.createDocumentFragment()
    this.pages = Array.from({ length: pdf.pageCount }, (_, index) => {
      const element = document.createElement('div')
      element.className = 'page position-relative bg-white'
      element.dataset.pageNumber = String(index + 1)
      fragment.append(element)
      return {
        element,
        viewport: index === this.currentPage ? initialViewport : undefined,
      }
    })
    container.firstElementChild!.replaceChildren(fragment)

    this.resizeObserver = new ResizeObserver(this.resize)
    this.resizeObserver.observe(container)
    container.addEventListener('scroll', this.schedule)
    container.addEventListener('dblclick', this.syncToCode)

    this.resize()
  }

  setZoom(zoom: string) {
    this.zoom = zoom
    this.fitPage = this.currentPage
    this.resize()
  }

  setPage(page: number) {
    if (Number.isInteger(page) && page > 0 && page <= this.pages.length) {
      this.currentPage = page - 1
      this.scrollToPage(this.currentPage)
    }
  }

  get position(): PdfScrollPosition {
    const index = this.visible[0] ?? this.currentPage
    const page = this.pages[index]
    const viewport = page.viewport
    if (!viewport || !this.rawScale || !this.container.clientHeight) return
    const bounds = this.container.getBoundingClientRect()
    const rect = page.element.getBoundingClientRect()
    const offset = this.pdfPoint(page, {
      x: bounds.left - rect.left,
      y: bounds.top - rect.top,
    })
    return {
      page: index,
      offset: { left: offset.x, top: offset.y },
      pageSize: { width: viewport.viewBox[2], height: viewport.viewBox[3] },
    }
  }

  async showHighlight(highlight?: HighlightData) {
    this.highlight = highlight
    this.clearHighlight()
    if (!highlight || !this.pages[highlight.page - 1]) return
    const index = highlight.page - 1
    const viewport = await this.viewport(index)
    if (this.closed || this.highlight !== highlight) return

    // SyncTeX coordinates start at the top of the PDF page.
    const top = viewport.viewBox[3] + 10 - highlight.v
    const a = this.transformPoint(viewport.pdfToCss, {
      x: highlight.h,
      y: top,
    })
    const b = this.transformPoint(viewport.pdfToCss, {
      x: highlight.h + highlight.width,
      y: top - highlight.height,
    })
    const left = Math.max(0, Math.min(a.x, b.x))
    const right = Math.min(viewport.width, Math.max(a.x, b.x))
    const upper = Math.max(0, Math.min(a.y, b.y))
    const lower = Math.min(viewport.height, Math.max(a.y, b.y))
    if (right <= left || lower <= upper) return

    const element = document.createElement('div')
    element.className = 'position-absolute pe-none'
    Object.assign(element.style, {
      left: (100 * left) / viewport.width + '%',
      top: (100 * upper) / viewport.height + '%',
      width: (100 * (right - left)) / viewport.width + '%',
      height: (100 * (lower - upper)) / viewport.height + '%',
      backgroundColor: 'rgb(255 255 0 / 50%)',
    })
    this.pages[index].element.append(element)
    this.highlightElement = element
    if (!this.needsBitmap(index)) this.startHighlightTimeout()
    this.currentPage = index
    this.scrollToPage(index, { left: highlight.h, top }, true)
  }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.resizeObserver.disconnect()
    this.container.removeEventListener('scroll', this.schedule)
    this.container.removeEventListener('dblclick', this.syncToCode)
    this.clearHighlight()
    this.clearPrefetch()
    this.pdf.close()
    for (const index of this.painted.keys()) this.releaseCanvas(index)
    this.container.firstElementChild?.replaceChildren()
  }

  private get cssScale() {
    return this.rawScale * PDF_TO_CSS_UNITS
  }

  private resize = () => {
    const { clientWidth, clientHeight } = this.container
    if (!clientWidth || !clientHeight) return
    const viewport = this.pages[this.fitPage].viewport ?? this.initialViewport
    let scale = Number(this.zoom)
    if (this.zoom === 'page-width') {
      scale =
        Math.max(1, clientWidth - 16) / (viewport.width * PDF_TO_CSS_UNITS)
    } else if (this.zoom === 'page-height') {
      scale =
        Math.max(1, clientHeight - 16) / (viewport.height * PDF_TO_CSS_UNITS)
    }
    if (!Number.isFinite(scale) || scale <= 0) scale = 1
    scale = Math.min(scale, 9.99)
    const dpr = window.devicePixelRatio || 1
    if (scale === this.rawScale && dpr === this.dpr) {
      this.schedule()
      return
    }

    const anchor = this.position ?? this.initialPosition
    this.initialPosition = undefined
    const dimensionsChanged = scale !== this.rawScale
    this.rawScale = scale
    this.dpr = dpr
    this.generation++
    this.clearPrefetch()
    if (dimensionsChanged) {
      for (const page of this.pages) this.sizePage(page)
      if (anchor) this.scrollToPage(anchor.page, anchor.offset)
      else if (this.currentPage > 0) this.scrollToPage(this.currentPage)
    }
    this.schedule()
  }

  private sizePage(page: PageView) {
    const viewport = page.viewport ?? this.initialViewport
    page.element.style.width = viewport.width * this.cssScale + 'px'
    page.element.style.height = viewport.height * this.cssScale + 'px'
  }

  private async viewport(index: number) {
    const page = this.pages[index]
    if (page.viewport) return page.viewport
    const viewport = await (page.pending ??= this.pdf.getViewport(index, {
      pixelSize: [1, 1],
    }))
    if (!this.closed && !page.viewport) {
      page.pending = undefined
      page.viewport = viewport
      if (
        viewport.width !== this.initialViewport.width ||
        viewport.height !== this.initialViewport.height
      ) {
        const anchor = this.pages[this.visible[0] ?? this.currentPage].element
        const top = anchor.getBoundingClientRect().top
        this.sizePage(page)
        this.container.scrollTop += anchor.getBoundingClientRect().top - top
      }
      if (index === this.fitPage) this.resize()
    }
    return viewport
  }

  private pdfPoint(page: PageView, { x, y }: Point) {
    return this.transformPoint(page.viewport!.cssToPdf, {
      x: x / this.cssScale,
      y: y / this.cssScale,
    })
  }

  private scrollToPage(
    index: number,
    offset?: { left: number; top: number },
    center = false
  ) {
    const { element, viewport } = this.pages[index]
    const page = element.getBoundingClientRect()
    const container = this.container.getBoundingClientRect()
    const point =
      offset && viewport
        ? this.transformPoint(viewport.pdfToCss, {
            x: offset.left,
            y: offset.top,
          })
        : { x: 0, y: 0 }
    this.container.scrollTo({
      left:
        this.container.scrollLeft +
        page.left -
        container.left +
        point.x * this.cssScale -
        (center ? container.width / 2 : 0),
      top:
        this.container.scrollTop +
        page.top -
        container.top +
        point.y * this.cssScale -
        (center ? container.height / 2 : 0),
    })
    this.schedule()
  }

  private syncToCode = (event: MouseEvent) => {
    const element = (event.target as Element).closest<HTMLElement>(
      '[data-page-number]'
    )
    const index = Number(element?.dataset.pageNumber) - 1
    const page = this.pages[index]
    if (!page?.viewport || !this.painted.has(index)) return
    const bounds = page.element.getBoundingClientRect()
    const point = this.pdfPoint(page, {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    })
    window.dispatchEvent(
      new CustomEvent('synctex:sync-to-position', {
        detail: {
          position: {
            page: index,
            offset: {
              left: point.x,
              top: page.viewport.viewBox[3] - point.y,
            },
          },
        },
      })
    )
  }

  private needsBitmap(page: number) {
    return this.painted.get(page)?.generation !== this.generation
  }

  private releaseCanvas(page: number) {
    const painted = this.painted.get(page)
    if (painted) {
      painted.canvas.width = 0
      painted.canvas.remove()
      this.painted.delete(page)
    }
  }

  private startHighlightTimeout() {
    if (this.highlightElement && this.highlightTimeout === undefined) {
      this.highlightTimeout = window.setTimeout(
        () => this.clearHighlight(),
        1100
      )
    }
  }

  private clearHighlight() {
    clearTimeout(this.highlightTimeout)
    this.highlightTimeout = undefined
    this.highlightElement?.remove()
    this.highlightElement = undefined
  }

  private clearPrefetch() {
    this.prefetched?.bitmap.close()
    this.prefetched = undefined
  }

  private visiblePages() {
    const { top, bottom } = this.container.getBoundingClientRect()
    // Find the first visible page without measuring the whole document.
    let first = 0
    let end = this.pages.length
    while (first < end) {
      const middle = Math.floor((first + end) / 2)
      if (this.pages[middle].element.getBoundingClientRect().bottom <= top) {
        first = middle + 1
      } else {
        end = middle
      }
    }
    const visible = []
    for (let i = first; i < this.pages.length; i++) {
      if (this.pages[i].element.getBoundingClientRect().top >= bottom) break
      visible.push(i)
    }
    return visible
  }

  private schedule = () => {
    if (this.closed || this.frame !== undefined) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      try {
        this.update()
      } catch (error) {
        this.events.onError(error)
      }
    })
  }

  private update() {
    if (!this.rawScale || !this.container.clientHeight) return
    this.visible = this.visiblePages()
    if (!this.visible.length) return
    if (!this.visible.includes(this.currentPage)) {
      this.currentPage = this.visible[0]
    }
    this.events.onViewChange(this.currentPage + 1, this.rawScale)
    const position = this.position
    if (position) this.events.onPosition(position)

    for (const index of this.painted.keys()) {
      if (!this.visible.includes(index)) this.releaseCanvas(index)
    }

    if (this.prefetched) {
      const { page, bitmap } = this.prefetched
      if (this.visible.includes(page)) {
        this.prefetched = undefined
        this.paint(page, bitmap)
      } else if (page !== this.nextPage) {
        this.clearPrefetch()
      }
    }

    const missing = this.needsBitmap(this.currentPage)
      ? this.currentPage
      : this.visible.find(page => this.needsBitmap(page))
    if (missing !== undefined) {
      const active = [...this.rendering].some(
        job =>
          job.generation === this.generation &&
          this.visible.includes(job.page)
      )
      if (!active && this.rendering.size < this.renderSlots)
        this.enqueue(missing)
      return
    }
    if (this.rendering.size || this.sizing) return

    const next = this.pages[this.nextPage]
    if (
      next &&
      !this.prefetched &&
      (!next.viewport || this.canPrefetch(this.pixelSize(next.viewport)))
    ) {
      this.enqueue(this.nextPage, true)
      return
    }
    if (this.nextViewport >= this.pages.length) return

    this.sizing = true
    const batch: Promise<PageViewport>[] = []
    while (
      batch.length < VIEWPORT_BATCH &&
      this.nextViewport < this.pages.length
    ) {
      const index = this.nextViewport++
      if (!this.pages[index].viewport) batch.push(this.viewport(index))
    }
    void Promise.all(batch)
      .catch(this.events.onError)
      .finally(() => {
        this.sizing = false
        this.schedule()
      })
  }

  private get nextPage() {
    return (this.visible.at(-1) ?? -1) + 1
  }

  private enqueue(page: number, prefetch = false) {
    const job = { page, generation: this.generation }
    this.rendering.add(job)
    void this.render(page, job.generation, prefetch)
      .catch(this.events.onError)
      .finally(() => {
        this.rendering.delete(job)
        this.schedule()
      })
  }

  private canPrefetch([width, height]: [number, number]) {
    return width * height * 4 <= PREFETCH_BYTES
  }

  private pixelSize(viewport: PageViewport): [number, number] {
    const width = viewport.width * this.cssScale
    const height = viewport.height * this.cssScale
    const maxPixels = browser.safari ? 4096 ** 2 : 32 * 1024 * 1024
    const maxSide = browser.safari ? 4096 : 32767
    const factor = Math.min(
      this.dpr,
      maxSide / Math.max(width, height),
      Math.sqrt(maxPixels / (width * height))
    )
    return [
      Math.max(1, Math.floor(width * factor)),
      Math.max(1, Math.floor(height * factor)),
    ]
  }

  private async render(index: number, generation: number, prefetch: boolean) {
    const viewport = await this.viewport(index)
    if (
      this.closed ||
      generation !== this.generation ||
      (!this.visible.includes(index) &&
        (!prefetch || index !== this.nextPage))
    )
      return
    const pixelSize = this.pixelSize(viewport)
    if (prefetch && !this.canPrefetch(pixelSize)) return
    const { bitmap } = await this.pdf.renderPage(index, {
      scale: this.cssScale,
      pixelSize,
    })
    if (!this.closed && generation === this.generation) {
      if (this.visible.includes(index)) {
        this.paint(index, bitmap)
        return
      }
      if (prefetch && index === this.nextPage) {
        this.prefetched = { page: index, bitmap }
        return
      }
    }
    bitmap.close()
  }

  private paint(index: number, bitmap: ImageBitmap) {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    canvas.className = 'd-block w-100 h-100'
    try {
      const context = canvas.getContext('bitmaprenderer')
      if (context) {
        context.transferFromImageBitmap(bitmap)
      } else {
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
      }
    } finally {
      bitmap.close()
    }
    this.releaseCanvas(index)
    this.pages[index].element.prepend(canvas)
    this.painted.set(index, { canvas, generation: this.generation })
    if (this.highlight?.page === index + 1) this.startHighlightTimeout()
    if (this.firstPaint) {
      this.firstPaint = false
      this.events.onFirstPaint()
    }
  }
}

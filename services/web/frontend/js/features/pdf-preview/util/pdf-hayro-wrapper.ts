import type {
  PageViewport,
  PdfDocument,
  PdfPage,
  Point,
  RenderOptions,
} from '@xsjk/hayro'
import type { PdfScrollPosition } from '@/shared/hooks/use-pdf-scroll-position'
import browser from '@/features/source-editor/extensions/browser'
import { pdfHighlightRectangle } from './synctex'
import type { HighlightData } from './types'
import { getZoomScale } from './zoom'

const PDF_TO_CSS_UNITS = 96 / 72
const PREFETCH_BYTES = 32 * 1024 * 1024
const VISIBLE_PAGE_BYTES = 50 * 1024 * 1024
const MAX_BITMAP_PIXELS = 32 * 1024 * 1024
const MAX_BITMAP_SIDE = browser.safari ? 4096 : 32767
const VIEWPORT_BATCH = 8
const SCROLL_INPUTS = ['wheel', 'touchmove']

type PageView = {
  element: HTMLDivElement
  page?: PdfPage
  viewport?: PageViewport
  pending?: Promise<PageViewport>
}

type PdfOffset = { left: number; top: number }

type BitmapRegion = NonNullable<RenderOptions['region']>
type RasterRegion = { dpr: number; bounds: BitmapRegion; padding: number }
type RasterTarget = { pixelSize: [number, number]; region?: RasterRegion }

type SyncTeXJump = {
  page: number
  offset: PdfOffset
  destination: PdfOffset
}

type ViewerEvents = {
  onViewChange: (page: number, zoom: number) => void
  onFirstPaint: () => void
  onError: (error: unknown) => void
}

type TransformPoint = (typeof import('@xsjk/hayro'))['transformPoint']

export default class PdfHayroWrapper {
  private readonly pages: PageView[]
  private readonly resizeObserver: ResizeObserver
  private readonly highlightObserver: IntersectionObserver
  private readonly painted = new Map<
    number,
    { canvas: HTMLCanvasElement; generation: number; region?: RasterRegion }
  >()
  private visible: number[] = []
  private readonly rendering = new Set<{ page: number; generation: number }>()
  private readonly renderSlots = navigator.hardwareConcurrency > 1 ? 2 : 1
  private sizing = false
  private nextViewport = 0
  private prefetched?: { page: number; bitmap: ImageBitmap; region?: RasterRegion }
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
  private highlights?: Map<Element, number | null>
  private jump?: SyncTeXJump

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
    this.highlightObserver = new IntersectionObserver(this.revealHighlights, {
      root: container,
    })
    container.addEventListener('scroll', this.schedule)
    container.addEventListener('scrollend', this.endJump)
    container.addEventListener('dblclick', this.syncToCode)
    for (const event of SCROLL_INPUTS) {
      container.addEventListener(event, this.cancelJump, { passive: true })
    }

    this.resize()
  }

  setZoom(zoom: string) {
    this.cancelJump()
    this.zoom = zoom
    this.fitPage = this.currentPage
    this.resize()
  }

  setPage(page: number) {
    if (Number.isInteger(page) && page > 0 && page <= this.pages.length) {
      this.cancelJump()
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

  async readPosition(): Promise<PdfScrollPosition> {
    if (this.closed || !this.container.clientHeight) return
    await this.viewport(this.visible[0] ?? this.currentPage)
    if (!this.closed) return this.position
  }

  async showHighlights(highlights?: readonly HighlightData[]) {
    this.cancelJump()
    this.clearHighlights()
    if (this.closed || !highlights?.length) return

    const batch = new Map<Element, number | null>()
    this.highlights = batch
    const marks = await Promise.all(
      highlights.map(async highlight => {
        const index = highlight.page - 1
        if (!this.pages[index]) return
        return this.createHighlight(highlight, await this.viewport(index))
      })
    )
    if (this.highlights !== batch) return

    const first = marks.find(mark => mark !== undefined)
    if (!first) {
      this.clearHighlights()
      return
    }

    for (const mark of marks) {
      if (!mark) continue
      const { page, element } = mark
      batch.set(element, null)
      this.pages[page].element.append(element)
      if (!this.needsBitmap(page)) this.highlightObserver.observe(element)
    }

    const { page, offset } = first
    const destination = this.scrollPosition(page, offset, true)
    this.jump = { page, offset, destination }
    this.currentPage = page
    this.enqueue(page)
    const { scrollLeft, scrollTop } = this.container
    this.container.scrollTo({ ...destination, behavior: 'smooth' })
    if (
      Math.abs(destination.left - scrollLeft) < 1 &&
      Math.abs(destination.top - scrollTop) < 1
    ) {
      this.jump = undefined
    }
    this.schedule()
  }

  private createHighlight(highlight: HighlightData, viewport: PageViewport) {
    const [pdfLeft, pdfBottom, pdfRight, pdfTop] = pdfHighlightRectangle(
      highlight,
      viewport.viewBox[3]
    )
    const a = this.transformPoint(viewport.pdfToCss, {
      x: pdfLeft,
      y: pdfTop,
    })
    const b = this.transformPoint(viewport.pdfToCss, {
      x: pdfRight,
      y: pdfBottom,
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
      opacity: '0',
    })
    return {
      page: viewport.pageIndex,
      element,
      offset: { left: pdfLeft, top: pdfTop },
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.jump = undefined
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.resizeObserver.disconnect()
    this.container.removeEventListener('scroll', this.schedule)
    this.container.removeEventListener('scrollend', this.endJump)
    this.container.removeEventListener('dblclick', this.syncToCode)
    for (const event of SCROLL_INPUTS) {
      this.container.removeEventListener(event, this.cancelJump)
    }
    this.clearHighlights()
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
      if (this.jump) this.cancelJump()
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

  private getPage(index: number) {
    const view = this.pages[index]
    return (view.page ??= this.pdf.getPage(index))
  }

  private async viewport(index: number) {
    const page = this.pages[index]
    if (page.viewport) return page.viewport
    const viewport = await (page.pending ??= this.getPage(index).getViewport({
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
        const delta = anchor.getBoundingClientRect().top - top
        if (delta && !this.jump) {
          this.container.scrollTop += delta
        }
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

  private scrollPosition(index: number, offset?: PdfOffset, center = false) {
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
    const top = Math.min(
      this.container.scrollHeight - this.container.clientHeight,
      Math.max(
        0,
        this.container.scrollTop +
          page.top -
          container.top +
          point.y * this.cssScale -
          (center ? container.height / 2 : 0)
      )
    )
    const left = Math.min(
      this.container.scrollWidth - this.container.clientWidth,
      Math.max(
        0,
        this.container.scrollLeft +
          page.left -
          container.left +
          point.x * this.cssScale -
          (center ? container.width / 2 : 0)
      )
    )
    return { left, top }
  }

  private scrollToPage(index: number, offset?: PdfOffset, center = false) {
    this.container.scrollTo(this.scrollPosition(index, offset, center))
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

  private needsBitmap(page: number, replenish = false) {
    const painted = this.painted.get(page)
    if (painted?.generation !== this.generation) return !replenish
    const lead = replenish ? ((painted.region?.padding ?? 0) * 2) / 3 : 0
    if (replenish && !lead) return false
    return !this.coversView(page, painted.region, lead)
  }

  private releaseCanvas(page: number) {
    const painted = this.painted.get(page)
    if (painted) {
      painted.canvas.width = 0
      painted.canvas.remove()
      this.painted.delete(page)
    }
  }

  private observeHighlights(page: number) {
    const highlights = this.highlights
    if (!highlights) return
    for (const element of this.pages[page].element.children) {
      if (highlights.get(element) === null) {
        this.highlightObserver.observe(element)
      }
    }
  }

  private revealHighlights = (entries: IntersectionObserverEntry[]) => {
    const highlights = this.highlights
    if (!highlights) return
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting || highlights.get(target) !== null) continue
      this.highlightObserver.unobserve(target)
      const element = target as HTMLDivElement
      element.style.opacity = '1'
      const timer = window.setTimeout(() => {
        element.remove()
        highlights.delete(element)
      }, 1100)
      highlights.set(element, timer)
    }
  }

  private clearHighlights() {
    const highlights = this.highlights
    this.highlights = undefined
    this.highlightObserver.disconnect()
    for (const [element, timer] of highlights ?? []) {
      if (timer !== null) clearTimeout(timer)
      element.remove()
    }
  }

  private clearPrefetch() {
    this.prefetched?.bitmap.close()
    this.prefetched = undefined
  }

  private cancelJump = () => {
    if (this.highlights?.size === 0) this.clearHighlights()
    if (!this.jump) return
    this.jump = undefined
    this.schedule()
  }

  private endJump = () => {
    const jump = this.jump
    if (!jump) return
    this.cancelJump()
    const { clientHeight, scrollHeight, scrollTop } = this.container
    const destination = Math.min(
      jump.destination.top,
      scrollHeight - clientHeight
    )
    // Recenter if page heights changed while the original scroll was in flight.
    if (Math.abs(scrollTop - destination) <= 1) {
      this.currentPage = jump.page
      this.scrollToPage(jump.page, jump.offset, true)
    }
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

    for (const index of this.painted.keys()) {
      if (!this.visible.includes(index)) this.releaseCanvas(index)
    }

    if (this.prefetched) {
      const { page, bitmap, region } = this.prefetched
      const visible = this.visible.includes(page)
      if (
        (!visible && page !== this.prefetchPage) ||
        !this.coversView(page, region)
      ) {
        this.clearPrefetch()
      } else if (visible) {
        this.prefetched = undefined
        this.paint(page, bitmap, region)
      }
    }

    if (this.jump) this.enqueue(this.jump.page)

    if (
      [...this.rendering].some(
        job =>
          job.generation === this.generation &&
          this.visible.includes(job.page)
      ) ||
      this.enqueue(this.currentPage) ||
      this.visible.some(
        page => page !== this.currentPage && this.enqueue(page)
      ) ||
      (!this.jump && this.enqueue(this.currentPage, true))
    ) {
      return
    }
    if (this.rendering.size || this.sizing || this.jump) return

    if (!this.prefetched && this.enqueue(this.prefetchPage)) return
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

  private get prefetchPage() {
    return this.jump?.page ?? (this.visible.at(-1) ?? -1) + 1
  }

  private enqueue(page: number, replenish = false) {
    const view = this.pages[page]
    const generation = this.generation
    if (
      !view ||
      this.prefetched?.page === page ||
      this.rendering.size >= this.renderSlots ||
      [...this.rendering].some(
        job => job.page === page && job.generation === generation
      ) ||
      !this.needsBitmap(page, replenish)
    )
      return false

    const task = view.viewport
      ? this.render(page, generation, view.viewport)
      : this.viewport(page).then(viewport =>
          this.render(page, generation, viewport)
        )
    if (!task) return false

    const job = { page, generation }
    this.rendering.add(job)
    void task
      .catch(this.events.onError)
      .finally(() => {
        this.rendering.delete(job)
        this.schedule()
      })
    return true
  }

  private visibleRegion(
    index: number,
    dpr: number,
    padding = 0,
    lookahead = 1
  ): BitmapRegion {
    const { viewport, element } = this.pages[index]
    const { width, height } = viewport!
    const { clientWidth, clientHeight, scrollLeft, scrollTop } = this.container
    const container = this.container.getBoundingClientRect()
    const page = element.getBoundingClientRect()
    const jump = this.jump
    const target = jump?.page === index ? jump.destination : undefined
    let left =
      container.left - page.left + (target?.left ?? scrollLeft) - scrollLeft
    let top = container.top - page.top + (target?.top ?? scrollTop) - scrollTop
    const pageWidth = width * this.cssScale
    const pageHeight = height * this.cssScale
    const viewWidth = clientWidth * lookahead
    const viewHeight = clientHeight * lookahead
    if (lookahead > 1) {
      if (
        left >= pageWidth ||
        left + clientWidth <= 0 ||
        top >= pageHeight ||
        top + clientHeight <= 0
      ) {
        return [0, 0, 0, 0]
      }
      left = Math.min(left, pageWidth - viewWidth)
      top = Math.min(top, pageHeight - viewHeight)
    }
    const paddingX = clientWidth * padding
    const paddingY = clientHeight * padding
    const x = Math.max(0, Math.floor((left - paddingX) * dpr))
    const y = Math.max(0, Math.floor((top - paddingY) * dpr))
    const right = Math.min(
      Math.ceil(pageWidth * dpr),
      Math.ceil((left + Math.max(viewWidth, clientWidth + paddingX)) * dpr)
    )
    const bottom = Math.min(
      Math.ceil(pageHeight * dpr),
      Math.ceil((top + Math.max(viewHeight, clientHeight + paddingY)) * dpr)
    )
    return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)]
  }

  private coversView(index: number, region?: RasterRegion, padding = 0) {
    if (!region) return true
    const [x, y, width, height] = this.visibleRegion(index, region.dpr, padding)
    const [left, top, rasterWidth, rasterHeight] = region.bounds
    return (
      !width ||
      !height ||
      (left <= x &&
        top <= y &&
        left + rasterWidth >= x + width &&
        top + rasterHeight >= y + height)
    )
  }

  private rasterTarget(
    index: number,
    visible: boolean
  ): RasterTarget | undefined {
    const nextScale = this.jump
      ? this.rawScale
      : Number(getZoomScale('zoom-out', this.rawScale))
    const lookahead = Math.max(1, this.rawScale / nextScale)
    let dpr = this.dpr / lookahead
    // Keep room for panning and one zoom-out in the same canvas.
    const { clientWidth, clientHeight } = this.container
    const pixelWidth = clientWidth * dpr
    const pixelHeight = clientHeight * dpr
    const limit = Math.min(
      (MAX_BITMAP_SIDE - 2) / Math.max(pixelWidth, pixelHeight),
      Math.sqrt(PREFETCH_BYTES / (4 * (pixelWidth + 2) * (pixelHeight + 2)))
    )
    // The zoom extension can share the right and bottom pan padding.
    let padding = Math.max(
      0,
      Math.min(0.5, limit - lookahead, (limit - 1) / 2)
    )
    let bounds = this.visibleRegion(index, dpr, padding, lookahead)
    const [, , width, height] = bounds
    if (!width || !height) return

    const factor = Math.min(
      MAX_BITMAP_SIDE / Math.max(width, height),
      Math.sqrt(MAX_BITMAP_PIXELS / (width * height))
    )
    if (factor < 1) {
      // Leave room for rounding the clipped edges in device pixels.
      dpr *= Math.min(
        Math.max(1, Math.floor(width * factor) - 2) / width,
        Math.max(1, Math.floor(height * factor) - 2) / height
      )
      padding = 0
      bounds = this.visibleRegion(index, dpr, padding, lookahead)
    }
    const viewport = this.pages[index].viewport!
    const scale = this.cssScale
    const pageWidth = Math.ceil(viewport.width * scale * dpr)
    const pageHeight = Math.ceil(viewport.height * scale * dpr)
    const pageBudget = visible ? VISIBLE_PAGE_BYTES : PREFETCH_BYTES
    if (
      Math.max(pageWidth, pageHeight) <= MAX_BITMAP_SIDE &&
      pageWidth * pageHeight * 4 <= pageBudget
    ) {
      return { pixelSize: [pageWidth, pageHeight] }
    }

    const [, top, , rasterHeight] = bounds
    if (
      pageWidth <= MAX_BITMAP_SIDE &&
      pageWidth * rasterHeight * 4 <= PREFETCH_BYTES
    ) {
      bounds = [0, top, pageWidth, rasterHeight]
    }
    return {
      pixelSize: [bounds[2], bounds[3]],
      region: { dpr, bounds, padding },
    }
  }

  private render(
    index: number,
    generation: number,
    viewport: PageViewport
  ) {
    const visible = this.visible.includes(index)
    if (
      this.closed ||
      generation !== this.generation ||
      (!visible && index !== this.prefetchPage)
    )
      return
    const scale = this.cssScale
    const dpr = this.dpr
    const width = Math.max(1, Math.floor(viewport.width * scale * dpr))
    const height = Math.max(1, Math.floor(viewport.height * scale * dpr))
    const wholePageFits =
      Math.max(width, height) <= MAX_BITMAP_SIDE &&
      width * height * 4 <= PREFETCH_BYTES
    if (!wholePageFits && !visible && this.jump?.page !== index) return
    const target: RasterTarget | undefined = wholePageFits
      ? { pixelSize: [width, height] }
      : this.rasterTarget(index, visible)
    if (!target) return

    const { pixelSize, region } = target
    const cacheable = pixelSize[0] * pixelSize[1] * 4 <= PREFETCH_BYTES
    if (!visible && !cacheable) return

    return this.getPage(index)
      .render(
        region
          ? { scale, dpr: region.dpr, region: region.bounds }
          : { scale, pixelSize }
      )
      .then(({ bitmap }) => {
        if (
          !this.closed &&
          generation === this.generation &&
          this.coversView(index, region)
        ) {
          if (this.visible.includes(index)) {
            this.paint(index, bitmap, region)
            return
          }
          if (cacheable && index === this.prefetchPage) {
            this.clearPrefetch()
            this.prefetched = { page: index, bitmap, region }
            return
          }
        }
        bitmap.close()
      })
  }

  private paint(index: number, bitmap: ImageBitmap, region?: RasterRegion) {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    if (region) {
      const { width, height } = this.pages[index].viewport!
      const [left, top] = region.bounds
      const pageWidth = width * this.cssScale * region.dpr
      const pageHeight = height * this.cssScale * region.dpr
      canvas.className = 'd-block position-absolute'
      Object.assign(canvas.style, {
        left: `${(100 * left) / pageWidth}%`,
        top: `${(100 * top) / pageHeight}%`,
        width: `${(100 * canvas.width) / pageWidth}%`,
        height: `${(100 * canvas.height) / pageHeight}%`,
      })
    } else {
      canvas.className = 'd-block w-100 h-100'
    }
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
    this.painted.set(index, { canvas, generation: this.generation, region })
    this.observeHighlights(index)
    if (this.firstPaint) {
      this.firstPaint = false
      this.events.onFirstPaint()
    }
  }
}

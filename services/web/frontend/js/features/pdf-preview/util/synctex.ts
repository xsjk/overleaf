import type { HighlightData } from './types'

export function pdfHighlightRectangle(
  { h, v, width, height }: HighlightData,
  viewBoxTop: number
): [left: number, bottom: number, right: number, top: number] {
  // SyncTeX measures from the top of the PDF page.
  const top = viewBoxTop + 10
  return [h, top - (v + height), h + width, top - v]
}

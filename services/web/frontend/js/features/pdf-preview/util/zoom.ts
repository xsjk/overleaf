export function getZoomScale(zoom: 'zoom-in' | 'zoom-out', scale: number) {
  return zoom === 'zoom-in'
    ? String(Math.min(scale * 1.25, 9.99))
    : String(Math.max(scale / 1.25, 0.1))
}

import { describe, expect, it } from 'vitest'
import { whereIs } from '../../src/renderer/src/ruler/placement'

describe('whereIs', () => {
  const view = { scrollTop: 1000, clientHeight: 800 } // shows 1000..1800

  it('on screen, or above / below it', () => {
    expect(whereIs({ top: 1200, bottom: 1240 }, view)).toBe('visible')
    expect(whereIs({ top: 900, bottom: 960 }, view)).toBe('above')
    expect(whereIs({ top: 1900, bottom: 1940 }, view)).toBe('below')
  })

  it('partly on screen counts as on screen; touching the edge does not', () => {
    expect(whereIs({ top: 980, bottom: 1010 }, view)).toBe('visible')
    expect(whereIs({ top: 1790, bottom: 1830 }, view)).toBe('visible')
    expect(whereIs({ top: 960, bottom: 1000 }, view)).toBe('above')
    expect(whereIs({ top: 1800, bottom: 1840 }, view)).toBe('below')
  })
})

import { describe, expect, it } from 'vitest'
import { parseHash } from '../router'

describe('parseHash query support', () => {
  it('keeps plain routes unchanged (no query field)', () => {
    expect(parseHash('#/download')).toEqual({ path: '#/download', name: 'download' })
    expect(parseHash('#/instances/abc/mods')).toEqual({
      path: '#/instances/abc/mods',
      name: 'instance',
      id: 'abc',
      section: 'mods',
    })
    expect(parseHash('#/')).toEqual({ path: '#/home', name: 'home' })
  })

  it('parses the download preselection query without changing the route name', () => {
    expect(
      parseHash('#/download?mc=1.21.1&loader=neoforge&loaderVersion=21.1.268'),
    ).toEqual({
      path: '#/download',
      name: 'download',
      query: { mc: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' },
    })
  })

  it('decodes percent-encoded values and drops empty keys', () => {
    expect(parseHash('#/download?mc=1.20.1&loader=forge&loaderVersion=47.2.0&x=a%20b')).toEqual({
      path: '#/download',
      name: 'download',
      query: { mc: '1.20.1', loader: 'forge', loaderVersion: '47.2.0', x: 'a b' },
    })
    expect(parseHash('#/download?')).toEqual({ path: '#/download', name: 'download' })
  })

  it('does not mistake a query for part of the path', () => {
    const route = parseHash('#/link?code=ABC123')
    expect(route.name).toBe('link')
    expect(route.query).toEqual({ code: 'ABC123' })
  })
})

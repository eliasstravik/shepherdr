// A view's files for the person (ui/download-file, as Claude takes it): embedded resources only (text, or blob in
// base64), never a resource_link; a name from the last part of each uri, a few characters made _; a file type that
// runs on its own refuses the whole request, with no dialog. The person says Download first (client.tsx).

export type File = { name: string; type: string; bytes: Uint8Array }

const BLOCKED = new Set(['exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'js', 'jse', 'vbs', 'wsf', 'jar', 'dmg', 'pkg', 'app', 'lnk', 'ps1', 'reg', 'apk'])

/** a file's name from its uri: its last path segment as it is (no decoding), `% : " * < > | ~ \` made _ */
export function nameOf(uri: string): string {
  const last = String(uri).split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? ''
  // no hidden or direction-turning characters (a name that shows as .pdf but is .exe), no dots or spaces at its end
  const n = last.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/[%:"*<>|~\\]/g, '_').replace(/[. ]+$/, '').trim()
  return n && n !== '.' && n !== '..' ? n : 'download'
}

/** the files a request holds -> them, or the words why it is refused */
export function filesOf(params: any): File[] | { error: string } {
  const list = Array.isArray(params?.contents) ? params.contents : null
  if (!list?.length) return { error: 'Invalid params for ui/download-file' }
  const out: File[] = []
  for (const c of list) {
    if (c?.type === 'resource_link') return { error: 'A resource_link cannot be downloaded: send the file itself.' }
    const r = c?.type === 'resource' ? c.resource : null
    if (!r || typeof r.uri !== 'string') return { error: 'Invalid params for ui/download-file' }
    const name = nameOf(r.uri)
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
    if (BLOCKED.has(ext)) return { error: `A .${ext} file can't be downloaded from a view.` }
    let bytes: Uint8Array
    if (typeof r.text === 'string') bytes = new TextEncoder().encode(r.text)
    else if (typeof r.blob === 'string') {
      try {
        bytes = Uint8Array.from(atob(r.blob), (ch) => ch.charCodeAt(0))
      } catch {
        return { error: `${name} isn't base64.` }
      }
    } else return { error: 'Invalid params for ui/download-file' }
    // saved as plain bytes: the browser goes by the name the person saw, never by the view's word for its type
    out.push({ name, type: 'application/octet-stream', bytes })
  }
  return out
}

/** saves each file through the browser's own download */
export function save(files: File[]) {
  for (const f of files) {
    const url = URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.type }))
    const a = document.createElement('a')
    a.href = url
    a.download = f.name
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}

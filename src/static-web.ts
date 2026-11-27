export interface StaticPageOptions {
  afterBuild?: boolean;
  entry?: string;
}

// Only this function is serialized. Its inputs are the isolated working directory
// and the controller-provided output directory; all imports are Node built-ins.
async function bundleStaticPage(
  options: StaticPageOptions,
  tree?: { readFile: (filename: string) => string | Buffer; paths: ReadonlySet<string> },
) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const fail = (message: string): never => {
    throw new Error(
      'Standalone page: ' +
        message +
        '. Supply a project-specific build or interaction check for this result.',
    );
  };
  const cwd = tree ? '/fixed-project' : fs.realpathSync('.');
  const relative = (file: string) => path.relative(cwd, file).split(path.sep).join('/');
  const exists = (file: string) => (tree ? tree.paths.has(relative(file)) : fs.existsSync(file));
  const real = (file: string) => (tree ? path.resolve(cwd, file) : fs.realpathSync(file));
  const read = (file: string) => (tree ? Buffer.from(tree.readFile(relative(file))) : fs.readFileSync(file));
  const contained = (root: string, target: string) => {
    const name = path.relative(root, target);
    return name !== '..' && !name.startsWith('..' + path.sep) && !path.isAbsolute(name);
  };
  const candidates = options.entry
    ? [options.entry]
    : options.afterBuild
      ? ['dist/index.html', 'build/index.html', 'out/index.html']
      : ['index.html'];
  const entries = candidates.filter((p) => exists(path.resolve(cwd, p)));
  if (entries.length !== 1) fail('expected one page entry among ' + candidates.join(', '));
  const entry = real(path.resolve(cwd, entries[0]));
  if (!contained(cwd, entry)) fail('the page entry is outside the fixed source');
  const site = path.dirname(entry);
  const mime: Record<string, string> = {
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.vtt': 'text/vtt',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.zip': 'application/zip',
  };
  const encode = (bytes: string | Buffer, type: string) =>
    'data:' + type + ';base64,' + Buffer.from(bytes).toString('base64');
  const sourceFiles = new Set([entry]);
  const cache = new Map<string, string>();
  const styles = new Set<string>();
  const resolveFile = (ref: string, parent: string) => {
    const raw = ref.trim();
    if (!raw || /^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(raw)) fail('external or unsupported resource ' + raw);
    const [location, fragment = ''] = raw.split('#', 2);
    const decoded = decodeURIComponent(location.split('?')[0]);
    if (!decoded || decoded.includes('\\') || /[\x00-\x1f]/.test(decoded)) fail('invalid resource ' + raw);
    const target = decoded.startsWith('/')
      ? path.resolve(site, '.' + decoded)
      : path.resolve(path.dirname(parent), decoded);
    if (!contained(site, target)) fail('resource escapes the site: ' + raw);
    const filename = real(target);
    if (!contained(site, filename) || !(tree ? exists(filename) : fs.statSync(filename).isFile()))
      fail('resource is outside the site or is not a file: ' + raw);
    sourceFiles.add(filename);
    return { filename, fragment: fragment ? '#' + fragment : '' };
  };
  const plain = (ref: string, parent: string, purpose = 'asset'): string => {
    if (ref.startsWith('#')) return ref;
    if (/^data:/i.test(ref)) return ref;
    const { filename, fragment } = resolveFile(ref, parent);
    const key = filename + '|' + purpose;
    if (!cache.has(key)) {
      const type = mime[path.extname(filename).toLowerCase()] ?? fail('unknown media type for ' + ref);
      const bytes = read(filename);
      if (
        type === 'image/svg+xml' &&
        /<(?:script|foreignObject)\b|(?:\b(?:href|src)\s*=\s*["'](?!#|data:))|url\(\s*["']?(?![#"'\s])|@import/i.test(
          bytes.toString(),
        )
      )
        fail('SVG has active or separately referenced content: ' + ref);
      if (purpose === 'script') checkScript(bytes.toString());
      cache.set(key, encode(bytes, type));
    }
    return cache.get(key)! + fragment;
  };
  function stylesheet(ref: string, parent: string): string {
    if (/^data:/i.test(ref)) fail('opaque embedded stylesheets cannot be inspected');
    const { filename } = resolveFile(ref, parent);
    if (styles.has(filename)) fail('cyclic stylesheet import at ' + ref);
    styles.add(filename);
    try {
      return encode(css(read(filename).toString(), filename), 'text/css');
    } finally {
      styles.delete(filename);
    }
  }
  function css(source: string, parent: string): string {
    // Skip comments and ordinary strings. @import retains layer, supports and media clauses.
    const token =
      /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'()\s]+))\s*\)|"([^"]*)"|'([^']*)')|url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'()\s]+))\s*\)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|@import\b|url\s*\(|(?:-webkit-)?image-set\s*\(/gi;
    return source.replace(token, (whole, ...groups) => {
      if (whole.startsWith('/*') || whole.startsWith('"') || whole.startsWith("'")) return whole;
      const imp = groups.slice(0, 5).find((v) => v !== undefined);
      if (imp !== undefined) return '@import url("' + stylesheet(imp, parent) + '")';
      const asset = groups.slice(5, 8).find((v) => v !== undefined);
      if (asset !== undefined) return 'url("' + plain(asset, parent) + '")';
      return fail('CSS resource expression requires an application bundler in ' + path.basename(parent));
    });
  }
  function checkScript(source: string) {
    // A no-chunks Vite build has a standard feature-detected modulepreload polyfill,
    // even when there are zero modulepreload links. Its single preload request can
    // only target a link in this document; external preload links are rejected below.
    const vitePreload =
      source.includes('modulepreload') &&
      source.includes('MutationObserver') &&
      source.includes('credentials');
    const code = vitePreload ? source.replace(/\bfetch\(\s*[\w$]+\.href\s*,\s*[\w$]+\s*\)/, '') : source;
    if (
      /\b(?:import\s*(?:[('"{*]|[\w$]+\s*(?:,|from\b))|import\.meta|export\s*(?:\*|\{[^}]*\})\s*from\b|require\s*\(|fetch\s*\(|XMLHttpRequest\b|WebSocket\b|EventSource\b|(?:Shared)?Worker\s*\(|serviceWorker\b|sendBeacon\s*\(|currentScript\s*\.\s*src|new\s+Image\s*\(|\.src\s*=)[\s\S]?/.test(
        code,
      )
    ) {
      fail('script needs modules, runtime resources or a backend');
    }
    if (
      /(?:["'`])(?:\.?\.?\/|\/)[^"'\s`]+\.(?:js|mjs|css|json|png|jpe?g|webp|svg|avif|wasm|woff2?)(?:[?#][^"'\s`]*)?(?:["'`])/i.test(
        code,
      )
    ) {
      fail('script contains an unbundled asset URL');
    }
  }
  const decodeAttr = (raw: string) =>
    raw.replace(/&(#x[0-9a-f]+|#\d+|[\w]+);/gi, (_, value: string) => {
      if (value[0] === '#')
        return String.fromCodePoint(
          value[1].toLowerCase() === 'x' ? parseInt(value.slice(2), 16) : Number(value.slice(1)),
        );
      const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
      return entities[value] ?? fail('unrecognized character reference in resource attribute');
    });
  const esc = (raw: string) => raw.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const parseAttrs = (tag: string, offset: number) => {
    const values = new Map<string, { value: string; start: number; end: number }>();
    const token = /\s+|\/?>|([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
    token.lastIndex = offset;
    while (token.lastIndex < tag.length) {
      const start = token.lastIndex,
        match = token.exec(tag);
      if (!match) fail('unsupported HTML attribute syntax');
      const [, key, dq, sq, bare] = match!;
      if (!key) continue;
      const name = key.toLowerCase();
      if (values.has(name)) fail('duplicate HTML attribute ' + key);
      values.set(name, { value: dq ?? sq ?? bare ?? '', start, end: token.lastIndex });
    }
    return values;
  };
  const source = read(entry).toString();
  const tagExp =
    /<!--[\s\S]*?-->|<![^>]*>|<\/[a-z][\w:-]*\s*>|<([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const output: string[] = [];
  let cursor = 0,
    policyPlaced = false;
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">`;
  let match: RegExpExecArray | null;
  while ((match = tagExp.exec(source))) {
    output.push(source.slice(cursor, match.index));
    cursor = tagExp.lastIndex;
    let tag = match[0];
    const name = match[1]?.toLowerCase();
    if (!name) {
      output.push(tag);
      continue;
    }
    if (
      [
        'base',
        'iframe',
        'frame',
        'object',
        'embed',
        'portal',
        'fencedframe',
        'applet',
        'noscript',
        'template',
      ].includes(name)
    )
      fail('element <' + name + '> needs a dedicated delivery check');
    const attrs = parseAttrs(tag, 1 + match[1].length);
    const attr = (key: string) => attrs.get(key)?.value.toLowerCase() ?? '';
    if (name === 'meta' && ['refresh', 'content-security-policy'].includes(attr('http-equiv')))
      fail('existing page policy or redirect must be preserved by its own pipeline');
    const edits: { start: number; end: number; text: string }[] = [];
    for (const [key, attrValue] of attrs) {
      const raw = attrValue.value;
      let result: string | undefined;
      if (key === 'style') result = css(decodeAttr(raw), entry);
      else if (key.startsWith('on')) checkScript(decodeAttr(raw));
      else if (key === 'srcset' || key === 'imagesrcset') {
        const srcset = decodeAttr(raw);
        if (!srcset || /data:/i.test(srcset)) fail('ambiguous inline srcset');
        result = srcset
          .split(',')
          .map((part) => {
            const c = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?[wx]))?$/);
            if (!c) return fail('unsupported srcset candidate');
            return plain(c[1], entry) + (c[2] ? ' ' + c[2] : '');
          })
          .join(', ');
      } else if (['href', 'xlink:href', 'src', 'poster', 'background'].includes(key)) {
        const ref = decodeAttr(raw);
        if (name === 'link' && key === 'href' && attr('rel').split(/\s+/).includes('stylesheet')) {
          if (attrs.has('integrity')) fail('stylesheet integrity needs a dedicated build');
          result = stylesheet(ref, entry);
        } else if (name === 'a' && attrs.has('download') && !/^data:/.test(ref)) result = plain(ref, entry);
        else if (name === 'a' || name === 'area') {
          if (ref && !ref.startsWith('#') && !(attrs.has('download') && /^data:/.test(ref)))
            fail('navigation leaves this standalone page: ' + ref);
        } else if (
          name === 'link' &&
          /(?:preload|prefetch|preconnect|manifest|canonical|alternate|dns-prefetch)/i.test(attr('rel'))
        )
          fail('document has additional navigation or preload dependencies: ' + ref);
        else if (name === 'script' && /^data:/i.test(ref))
          fail('opaque embedded script needs its own interaction check');
        else result = plain(ref, entry, name === 'script' ? 'script' : 'asset');
      } else if (['action', 'formaction', 'srcdoc', 'ping', 'manifest', 'xml:base'].includes(key))
        fail('runtime destination on <' + name + '>');
      if (result !== undefined)
        edits.push({ start: attrValue.start, end: attrValue.end, text: key + '="' + esc(result) + '"' });
    }
    for (const edit of edits.reverse()) tag = tag.slice(0, edit.start) + edit.text + tag.slice(edit.end);
    if (!policyPlaced && name !== 'html' && name !== 'head') {
      output.push(policy);
      policyPlaced = true;
    }
    output.push(tag);
    if (!policyPlaced && name === 'head') {
      output.push(policy);
      policyPlaced = true;
    }
    if (['script', 'style', 'textarea', 'title'].includes(name)) {
      const close = new RegExp('</' + name + '\\s*>', 'ig');
      close.lastIndex = cursor;
      const end = close.exec(source);
      if (!end) fail('unclosed <' + name + '>');
      const raw = source.slice(cursor, end!.index);
      if (name === 'script' && (!attr('type') || /(?:module|(?:java|ecma)script)/.test(attr('type'))))
        checkScript(raw);
      if (name === 'script' && attr('type') === 'importmap')
        fail('an import map needs its own bundled result');
      output.push(name === 'style' ? css(raw, entry) : raw, end![0]);
      cursor = close.lastIndex;
      tagExp.lastIndex = cursor;
    }
  }
  if (!policyPlaced || !source.trim()) fail('entry contains no deliverable HTML document');
  output.push(source.slice(cursor));
  if (tree) return;
  const dir = process.env.PARAREPO_OUTPUT_DIR;
  if (!dir) throw new Error('Missing evidence output directory.');
  fs.writeFileSync(path.join(dir, 'result.html'), output.join(''), { flag: 'wx' });
  console.log(
    'Bundled standalone page and ' +
      (sourceFiles.size - 1) +
      ' local resources. Product interactions require their own acceptance checks.',
  );
}

export function staticPageProgram(options: StaticPageOptions = {}): string {
  return 'await (' + bundleStaticPage.toString() + ')(' + JSON.stringify(options) + ');';
}

/** Inspect only caller-supplied blobs from a fixed source snapshot. No project program runs. */
export async function probeStaticPage(
  readFile: (repoRelative: string) => string | Buffer,
  files: readonly string[],
  options: StaticPageOptions = {},
): Promise<{ supported: boolean; reason?: string }> {
  try {
    await bundleStaticPage(options, { readFile, paths: new Set(files) });
    return { supported: true };
  } catch (error) {
    return { supported: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

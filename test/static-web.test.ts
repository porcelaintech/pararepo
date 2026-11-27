import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { probeStaticPage, staticPageProgram } from '../src/static-web.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pararepo-static-test-'));
  const repo = join(root, 'source'),
    out = join(root, 'out');
  mkdirSync(repo);
  mkdirSync(out);
  const put = (name: string, contents: string | Buffer) => {
    const dest = join(repo, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, contents);
  };
  const run = (afterBuild = false) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', staticPageProgram({ afterBuild })], {
      cwd: repo,
      env: { ...process.env, PARAREPO_OUTPUT_DIR: out },
      encoding: 'utf8',
    });
  return { root, repo, out, put, run, close: () => rmSync(root, { force: true, recursive: true }) };
}
test('bundles a genuine offline page with nested CSS, relative assets and ordinary DOM JavaScript', (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    'index.html',
    '<!doctype html><html><head><title>Example</title><link rel="stylesheet" href="styles/main.css"></head><body><button id="run">Start</button><img src="/images/pixel.png" alt=""><script src="main.js"></script></body></html>',
  );
  f.put(
    'styles/main.css',
    '@import "./internal/colors.css" screen; button {background-image:url(../images/pixel.png)}',
  );
  f.put('styles/internal/colors.css', 'button{color:rgb(1,2,3)}');
  f.put(
    'images/pixel.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xw0sAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  f.put('main.js', "document.querySelector('button').onclick = e => {e.target.textContent='Started'}");
  const proc = f.run();
  assert.equal(proc.status, 0, proc.stderr);
  const html = readFileSync(join(f.out, 'result.html'), 'utf8');
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /src="data:image\/png;base64,/);
  assert.match(html, /src="data:text\/javascript;base64,/);
  const outerCss = Buffer.from(html.match(/href="data:text\/css;base64,([^"]+)"/)![1], 'base64').toString();
  assert.match(outerCss, /@import url\("data:text\/css;base64,/);
  assert.match(outerCss, /url\("data:image\/png;base64,/);
});
test('rejects missing resources, source escapes and unresolved runtime modules with no result', (t) => {
  const f = fixture();
  t.after(f.close);
  f.put('index.html', '<img src="missing.png">');
  assert.notEqual(f.run().status, 0);
  assert.ok(!existsSync(join(f.out, 'result.html')));
  f.put('index.html', '<img src="../secret.png">');
  assert.match(f.run().stderr, /escapes the site/);
  f.put('index.html', '<script type="module">import("./other.js")</script>');
  assert.match(f.run().stderr, /runtime resources/);
  f.put('index.html', '<img src="https://example.com/remote.png">');
  assert.match(f.run().stderr, /external or unsupported resource/);
});
test('built single-module page still executes its button interaction in a browser after source removal', (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    'dist/index.html',
    '<!doctype html><html><head><script type="module" src="/assets/bundle.js"></script></head><body><button>Start</button><output id="log"></output></body></html>',
  );
  f.put(
    'dist/assets/bundle.js',
    "const b=document.querySelector('button');b.onclick=()=>{document.querySelector('output').textContent='executed in browser'};b.click();",
  );
  const built = f.run(true);
  assert.equal(built.status, 0, built.stderr);
  unlinkSync(join(f.repo, 'dist/assets/bundle.js'));
  unlinkSync(join(f.repo, 'dist/index.html'));
  const chrome = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find(existsSync);
  if (!chrome) {
    t.skip('Chrome is unavailable for the browser interaction check.');
    return;
  }
  const check = spawnSync(
    chrome,
    [
      '--headless',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--no-first-run',
      '--no-default-browser-check',
      '--user-data-dir=' + join(f.root, 'browser-profile'),
      '--dump-dom',
      '--virtual-time-budget=1200',
      pathToFileURL(join(f.out, 'result.html')).href,
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /<output id="log">executed in browser<\/output>/);
});

test('qualification reads only fixed blobs and rejects a backend even when a static entry exists', async () => {
  const tree: Record<string, string> = {
    'index.html': '<head></head><button>Export</button><script src="export.js"></script>',
    'export.js': "document.querySelector('button').onclick=()=>fetch('/export')",
  };
  const inspect = () => probeStaticPage((p) => tree[p], Object.keys(tree));
  assert.equal((await inspect()).supported, false);
  tree['export.js'] = "document.querySelector('button').onclick=e=>{e.target.textContent='Done'}";
  assert.equal((await inspect()).supported, true);
});

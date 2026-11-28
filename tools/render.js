#!/usr/bin/env node
/* Render the deterministic canvas frame-by-frame at 1080x1920, then mux the
   supplied narration with the locally generated music/effect stems. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const { chromium: playwrightChromium } = require('playwright-core');
const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out');
const AUDIO = path.join(ROOT, 'ElevenLabs_2026-11-28T00_08_49_Jason - Energetic, Joyful and Friendly_eleven_v4.mp3');
const VISUAL = path.join(OUT, 'visual.mp4');
const FINAL = path.join(OUT, 'final.mp4');
const FPS = 30;
const WIDTH = 1080;
const HEIGHT = 1920;
// Render at half-size for practical headless throughput, then upscale with a
// high-quality filter to the configured native output. The artifact itself
// remains a native 1080x1920 canvas in normal playback/export mode.
const RENDER_SCALE = 0.5;

function probeDuration(file) {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const match = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) throw new Error(`Could not determine audio duration for ${file}`);
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function serveProject() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.json': 'application/json; charset=utf-8'
  };
  const server = http.createServer((req, res) => {
    try {
      const requestPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const relative = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
      const filename = path.resolve(ROOT, relative);
      if (!filename.startsWith(ROOT) || !fs.existsSync(filename) || fs.statSync(filename).isDirectory()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      res.writeHead(200, {
        'Content-Type': mime[path.extname(filename).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(filename).pipe(res);
    } catch (error) {
      res.writeHead(500); res.end(String(error));
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function waitForDrain(stream) {
  return new Promise(resolve => stream.once('drain', resolve));
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: options.stdio || ['ignore', 'inherit', 'inherit'] });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)));
  });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (!fs.existsSync(AUDIO)) throw new Error(`Missing voiceover: ${AUDIO}`);
  const duration = probeDuration(AUDIO);
  console.log(`Master clock: ${duration.toFixed(3)} seconds`);

  const audioBuild = spawnSync('python3', [path.join(ROOT, 'tools', 'generate_audio.py'), duration.toFixed(3)], { cwd: ROOT, stdio: 'inherit' });
  if (audioBuild.status !== 0) throw new Error('Audio stem generation failed');

  const server = await serveProject();
  const port = server.address().port;
  let browser;
  try {
    const chromiumModule = await import('@sparticuz/chromium');
    const bundledChromium = chromiumModule.default;
    // The package's Lambda bundle includes the NSS/NSPR libraries, but the local
    // Debian image does not. Inflate that small compatibility bundle and expose it
    // before Chromium is spawned.
    await chromiumModule.inflate(path.join(ROOT, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
    chromiumModule.setupLambdaEnvironment('/tmp/al2023/lib');
    const executablePath = await bundledChromium.executablePath();
    browser = await playwrightChromium.launch({
      headless: true,
      executablePath,
      args: [
        ...(bundledChromium.args || []),
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--font-render-hinting=medium'
      ]
    });
    const context = await browser.newContext({ viewport: { width: Math.round(WIDTH * RENDER_SCALE), height: Math.round(HEIGHT * RENDER_SCALE) }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('console', message => {
      if (message.type() === 'error') console.error('[browser]', message.text());
    });
    page.on('pageerror', error => console.error('[pageerror]', error.message));
    await page.goto(`http://127.0.0.1:${port}/index.html?render=1&scale=${RENDER_SCALE}&duration=${duration.toFixed(3)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__READY__ === true, null, { timeout: 30000 });
    await page.evaluate(() => document.fonts && document.fonts.ready);
    await page.evaluate(() => window.seek(0));

    const encoder = spawn(ffmpeg, [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-framerate', String(FPS),
      '-i', 'pipe:0',
      '-an',
      '-vf', `scale=${WIDTH}:${HEIGHT}:flags=lanczos`,
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      VISUAL
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    let ffmpegError = '';
    encoder.stderr.on('data', chunk => { ffmpegError += chunk.toString(); });
    encoder.once('error', error => { throw error; });
    const totalFrames = Math.ceil(duration * FPS);
    console.log(`Rendering ${totalFrames} frames at ${WIDTH}x${HEIGHT}…`);
    for (let i = 0; i < totalFrames; i++) {
      await page.evaluate(time => window.seek(time), i / FPS);
      const png = await page.locator('#stage').screenshot({ type: 'png', animations: 'disabled' });
      if (!encoder.stdin.write(png)) await waitForDrain(encoder.stdin);
      if (i % FPS === 0 || i === totalFrames - 1) {
        process.stdout.write(`\r  frame ${String(i + 1).padStart(4, ' ')}/${totalFrames}`);
      }
    }
    encoder.stdin.end();
    const [exitCode] = await once(encoder, 'close');
    process.stdout.write('\n');
    if (exitCode !== 0) throw new Error(`Video encoding failed (${exitCode})\n${ffmpegError}`);
    await context.close();
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }

  console.log('Muxing narration, ducked music, and sparse glass effects…');
  const filter = [
    '[1:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[voice][duckkey]',
    '[2:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.34[music]',
    '[music][duckkey]sidechaincompress=threshold=0.035:ratio=5:attack=20:release=360:makeup=1[duckedmusic]',
    '[3:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.68[sfx]',
    '[voice][duckedmusic][sfx]amix=inputs=3:duration=first:dropout_transition=2,alimiter=limit=0.95[audio]'
  ].join(';');
  await run(ffmpeg, [
    '-y',
    '-i', VISUAL,
    '-i', AUDIO,
    '-i', path.join(OUT, 'music.wav'),
    '-i', path.join(OUT, 'sfx.wav'),
    '-filter_complex', filter,
    '-map', '0:v:0',
    '-map', '[audio]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '44100',
    '-shortest',
    '-movflags', '+faststart',
    FINAL
  ]);
  console.log(`Done: ${FINAL}`);
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

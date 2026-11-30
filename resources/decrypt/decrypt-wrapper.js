// Wraps decrypt.js: patches child_process to add windowsHide + redirect ffmpeg to
// the bundled binary, then loads the ESM module via dynamic import.
const childProcess = require('child_process');
const path = require('path');
const fs = require('fs');
const { timedVideo } = require('./source-timing');
const { resolveFfmpegCommand } = require('./ffmpeg-redirect');

// Patch spawn to add windowsHide on Windows and redirect bare `ffmpeg` to the
// bundled ffmpeg-static binary (path passed in via CCTVDL_FFMPEG) so users don't
// need ffmpeg on their PATH.
const originalSpawn = childProcess.spawn;
let sourceFile, scratch, finished = false;
childProcess.spawn = function(cmd, args, options) {
  const opts = options || {};
  if (process.platform === 'win32') {
    opts.windowsHide = true;
  }
  const bin = resolveFfmpegCommand(cmd);
  if (args.at(-1) === process.argv[3]) {
    // The helper's final mux has the decrypted elementary stream but no clocks.
    const video = args[args.indexOf('-i') + 1];
    const crc = childProcess.execFileSync(bin, ['-v', 'error', '-f', 'h264', '-i', video,
      '-map', '0:v:0', '-c', 'copy', '-f', 'framecrc', '-'], { encoding: 'utf8', windowsHide: true });
    const sizes = crc.split(/\r?\n/).filter(line => /^0,/.test(line)).map(line => Number(line.split(',')[4]));
    const pes = path.join(scratch, 'video.pes');
    fs.writeFileSync(pes, timedVideo(fs.readFileSync(sourceFile), fs.readFileSync(video), sizes));
    const result = path.join(scratch, 'segment.ts');
    args = ['-v', 'error', '-y', '-copyts', '-f', 'mpeg', '-c:v', 'h264', '-i', pes,
      '-i', sourceFile, '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-mpegts_copyts', '1',
      '-avoid_negative_ts', 'disabled', '-muxdelay', '0', '-f', 'mpegts', result];
    const child = originalSpawn.call(this, bin, args, opts);
    child.once('exit', code => {
      if (code === 0 && fs.statSync(result).size > 0) {
        fs.renameSync(result, process.argv[3]);
        finished = true;
      }
    });
    return child;
  }
  return originalSpawn.call(this, bin, args, opts);
};

const originalExec = childProcess.exec;
childProcess.exec = function(cmd, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const opts = options || {};
  if (process.platform === 'win32') {
    opts.windowsHide = true;
  }
  return originalExec.call(this, cmd, opts, callback);
};

const originalExecSync = childProcess.execSync;
childProcess.execSync = function(cmd, options) {
  const opts = options || {};
  if (process.platform === 'win32') {
    opts.windowsHide = true;
  }
  return originalExecSync.call(this, cmd, opts);
};

// decrypt.js uses ESM import() internally, must load via dynamic import
// On Windows, import() requires file:// URLs, not raw paths
const { pathToFileURL } = require('url');
const decryptPath = path.join(__dirname, 'decrypt.js');
const decryptURL = pathToFileURL(decryptPath).href;
async function main() {
  if (!process.argv[3] || process.argv[2] === '--help') return import(decryptURL);
  scratch = fs.mkdtempSync(path.join(path.dirname(process.argv[3]), '.h5e-'));
  process.on('exit', () => {
    if (!finished) process.exitCode = 1;
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  if (/^https?:\/\//i.test(process.argv[2])) {
    sourceFile = path.join(scratch, 'source.ts');
    const response = await fetch(process.argv[2], { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!response.ok) throw Error('HTTP ' + response.status + ' fetching H5E segment');
    fs.writeFileSync(sourceFile, Buffer.from(await response.arrayBuffer()));
  } else {
    sourceFile = path.resolve(process.argv[2]);
  }
  process.argv[2] = sourceFile;
  await import(decryptURL);
}
main().catch(err => {
  console.error('Failed to load decrypt.js:', err);
  process.exit(1);
});

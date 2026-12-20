import { readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { digest } from './config.js';

function run() {
  const [socketPath, file, ...extra] = process.argv.slice(2);
  if (!socketPath || !file || extra.length) throw new Error('args');
  const info = statSync(file);
  if (!info.isFile() || info.size > 70 || process.platform !== 'win32' && (info.mode & 0o077)) throw new Error('mode');
  const token = digest.parse(readFileSync(file, 'utf8').trim());
  const socket = connect(socketPath);
  let connected = false;
  let inputEnded = false;
  process.stdin.once('end', () => { inputEnded = true; });
  socket.once('connect', () => {
    connected = true;
    socket.write(token + '\n');
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
  // A rejected credential can surface as EPIPE after the close has started. The close handler reports it.
  socket.on('error', () => {
    if (connected) return;
    process.stderr.write('melo MCP へ接続できません。ソケットと資格情報を確認してください。\n');
    process.exitCode = 1;
  });
  socket.once('close', () => {
    // Pausing stdin keeps a pending pipe read alive on Windows, so the process would outlive the connection.
    process.stdin.unpipe(socket);
    process.stdin.destroy();
    if (!connected || inputEnded) return;
    process.stderr.write('melo が接続を終了しました。資格情報の失効か melo の再起動を確認してください。\n');
    process.exitCode = 1;
  });
}

try { run(); }
catch {
  process.stderr.write('ソケットのパスと保護された melo MCP 資格情報ファイルを指定してください。\n');
  process.exitCode = 1;
}

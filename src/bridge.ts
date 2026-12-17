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
  socket.once('connect', () => {
    socket.write(token + '\n');
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
  socket.once('error', () => {
    process.stderr.write('melo MCP へ接続できません。ソケットと資格情報を確認してください。\n');
    process.exitCode = 1;
  });
  socket.once('close', () => process.stdin.pause());
}

try { run(); }
catch {
  process.stderr.write('ソケットのパスと保護された melo MCP 資格情報ファイルを指定してください。\n');
  process.exitCode = 1;
}

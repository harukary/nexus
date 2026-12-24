const args = process.argv.slice(2);
const sessionId = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
const emit = (data) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...data }) + '\n');
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  emit({ type: 'system', subtype: 'init' });
  if (input === 'wait') {
    const timer = setInterval(() => {}, 1000);
    process.on('SIGINT', () => { clearInterval(timer); process.exitCode = 130; });
    return;
  }
  for (const [id, text] of [['first', 'working'], ['second', input], ['second', input]]) {
    emit({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
  }
  emit({ type: 'result', result: input, is_error: false });
});

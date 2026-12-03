// Escape controls in names, paths and peer-supplied text before printing to a terminal.
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const escaped = ch => '\\u{' + ch.codePointAt(0).toString(16) + '}';

export function singleLine(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(controls, escaped);
}

export function terminalBody(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(controls, ch => ch === '\n' ? ch : escaped(ch));
}

export function outputMode({json, human}) {
  if (json) return 'json';
  return human || process.stdout.isTTY ? 'human' : 'plain';
}

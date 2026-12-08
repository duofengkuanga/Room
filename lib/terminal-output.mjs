// Escape controls in names, paths and peer-supplied text before printing to a terminal.
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const escaped = ch => '\\u{' + ch.codePointAt(0).toString(16) + '}';

export function singleLine(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(controls, escaped);
}

function cleanBody(value, allowed) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(controls, ch => allowed.includes(ch) ? ch : escaped(ch));
}

export function terminalBody(value) {
  return cleanBody(value, '\n');
}

export function quotedBody(value) {
  // Quoted chat text can contain tab-indented code and emoji joined with U+200D.
  return cleanBody(value, '\n\t\u200d').split('\n').map(line => line ? '> ' + line : '>').join('\n');
}

export const privateChannel = channel => /^(?:dm|lan)-/.test(channel);

export function outputMode({json, human}) {
  if (json) return 'json';
  return human || process.stdout.isTTY ? 'human' : 'plain';
}

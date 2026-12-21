'use strict';

const crypto = require('node:crypto');

function readHidden(prompt) {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.reject(new Error('Run this command in an interactive terminal.'));
  }

  return new Promise((resolve, reject) => {
    let password = '';
    let finished = false;
    process.stdout.write(prompt);
    input.setEncoding('utf8');
    input.setRawMode(true);
    input.resume();

    function finish(error) {
      if (finished) return;
      finished = true;
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (error) reject(error);
      else resolve(password);
    }

    function onData(chunk) {
      for (const character of chunk) {
        if (character === '\u0003') return finish(new Error('Cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u007f' || character === '\b') {
          password = Array.from(password).slice(0, -1).join('');
          continue;
        }
        if (character >= ' ' && character !== '\u001b') password += character;
      }
    }

    input.on('data', onData);
  });
}

async function main() {
  const password = await readHidden('New admin password (minimum 14 characters): ');
  if ([...password].length < 14) throw new Error('Password must be at least 14 characters.');
  const confirmation = await readHidden('Confirm new admin password: ');
  if (password !== confirmation) throw new Error('Passwords do not match.');

  const salt = crypto.randomBytes(16).toString('base64url');
  const digest = crypto.scryptSync(password, salt, 64).toString('hex');
  process.stdout.write('ADMIN_PASSWORD_HASH=scrypt$' + salt + '$' + digest + '\n');
}

main().catch(error => {
  process.stderr.write((error.message || 'Could not create password hash.') + '\n');
  process.exitCode = 1;
});

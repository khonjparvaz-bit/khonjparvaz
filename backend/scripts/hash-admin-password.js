'use strict';

const crypto = require('node:crypto');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const password = input.replace(/[\r\n]+$/, '');
  if (password.length < 14) {
    process.stderr.write('رمز باید دست‌کم ۱۴ نویسه داشته باشد.\n');
    process.exitCode = 1;
    return;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(password, salt, 64).toString('hex');
  process.stdout.write('scrypt$' + salt + '$' + digest + '\n');
});

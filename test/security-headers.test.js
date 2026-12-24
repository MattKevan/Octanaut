const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the site only runs its own scripts', () => {
  const match = read('netlify.toml').match(/Content-Security-Policy = "([^"]+)"/);
  assert.ok(match, 'policy is missing');
  const policy = Object.fromEntries(match[1].split(';').map(part => {
    const [name, ...values] = part.trim().split(/\s+/);
    return [name, values.join(' ')];
  }));
  assert.equal(policy['script-src'], "'self'");
  assert.equal(policy['connect-src'], "'self' https://ftp.modland.com");
  assert.equal(policy['object-src'], "'none'");
  assert.equal(policy['base-uri'], "'none'");
});

test('index.html has nothing the policy would block', () => {
  const html = read('web/index.html');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i);
});

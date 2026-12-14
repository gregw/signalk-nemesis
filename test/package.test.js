'use strict';
/*
 * The published package ships exactly the screenshots the README shows, and lists the same
 * ones for the app store's gallery (signalk.screenshots).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

test('only the screenshots the README shows are packaged and listed', () => {
    const shown = [...readme.matchAll(/!\[[^\]]*\]\((docs\/[^)\s]+)\)/g)].map((m) => m[1]);
    assert.ok(shown.length > 0, 'the README shows screenshots as Markdown images');
    const packaged = pkg.files.filter((f) => f.startsWith('docs'));
    assert.deepEqual([...packaged].sort(), [...shown].sort(), 'files lists each shown screenshot, no folder');
    assert.deepEqual([...pkg.signalk.screenshots].sort(), [...shown].sort());
    for (const f of shown) assert.ok(fs.statSync(path.join(root, f)).isFile(), f);
    assert.doesNotMatch(readme, /<img\b/, 'the app store does not render HTML images');
});

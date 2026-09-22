#!/usr/bin/env node
/**
 * Stages the frontend for a Cloudflare Pages deploy: copies
 * duck_game_enhanced.html -> .cf-pages-deploy/index.html and mirrors
 * images/ -> .cf-pages-deploy/images/ (so duck/egg sprites referenced by a
 * relative imageUrl like "images/ducks/ruby.png" are actually served in
 * production, not just over a local file:// open). No separate image host
 * needed — Cloudflare Pages serves them from the same deploy as the page.
 *
 * This script only stages files locally; it does NOT run `wrangler pages
 * deploy` itself (publishing is a deliberate, separate step you run and
 * watch — see the printed command at the end).
 *
 * USAGE
 *   node scripts/deploy-frontend.js
 */

'use strict';
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_SRC = path.join(REPO_ROOT, 'duck_game_enhanced.html');
const DEPLOY_DIR = path.join(REPO_ROOT, '.cf-pages-deploy');
const IMAGES_SRC = path.join(REPO_ROOT, 'images');
const IMAGES_DEST = path.join(DEPLOY_DIR, 'images');

function rmrf(p) {
    fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    let copied = 0;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copied += copyDir(s, d);
        } else if (entry.isFile()) {
            fs.copyFileSync(s, d);
            copied++;
        }
    }
    return copied;
}

function main() {
    if (!fs.existsSync(HTML_SRC)) {
        throw new Error(`Missing ${HTML_SRC}`);
    }
    fs.mkdirSync(DEPLOY_DIR, { recursive: true });

    fs.copyFileSync(HTML_SRC, path.join(DEPLOY_DIR, 'index.html'));
    console.log(`Copied duck_game_enhanced.html -> .cf-pages-deploy/index.html`);

    // Full mirror: wipe the old staged images/ so a sprite you renamed or
    // deleted locally doesn't linger in the deploy folder forever.
    rmrf(IMAGES_DEST);
    let imageCount = 0;
    if (fs.existsSync(IMAGES_SRC)) {
        imageCount = copyDir(IMAGES_SRC, IMAGES_DEST);
    }
    console.log(`Mirrored images/ -> .cf-pages-deploy/images/ (${imageCount} file${imageCount === 1 ? '' : 's'})`);

    if (imageCount === 0) {
        console.log('\n(No image files found under images/ yet — that\'s fine, ducks just render as');
        console.log('emoji/color until imageUrl is set. Nothing broken, nothing to deploy for sprites.)');
    }

    console.log('\nStaged and ready. To actually publish:');
    console.log('  wrangler pages deploy .cf-pages-deploy --project-name duckrng');
}

try {
    main();
} catch (err) {
    console.error(err.message || err);
    process.exitCode = 1;
}

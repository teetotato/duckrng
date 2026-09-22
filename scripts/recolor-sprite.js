#!/usr/bin/env node
/**
 * Recolors a sprite PNG to a target hue while preserving its shading shape
 * (highlight/shadow/line-art detail): converts each visible pixel to HSL,
 * overrides hue/saturation, and *remaps* lightness — normalized within this
 * image's own min/max lightness — into a target output range, rather than
 * just preserving the original lightness verbatim. A flat hue-shift alone
 * produces a washed-out result on a pale source sprite (like the egg art in
 * this project, which is a near-white base); remapping the lightness range
 * is what actually makes a "dark X" or "pale X" variant read as such.
 * Alpha (transparency) is left untouched.
 *
 * Used to make "Legally Distinct College Mascot Egg"'s sprite (a dark-navy
 * recolor of Duck Egg.png) — see images/eggs/college-mascot-egg/.
 *
 * USAGE
 *   node scripts/recolor-sprite.js <src.png> <dest.png> [options]
 *
 * OPTIONS
 *   --hue=<0-360>      Target hue in degrees. Default 228 (navy blue).
 *   --sat=<0-1>         Target saturation. Default 0.60.
 *   --min-l=<0-1>       Output lightness floor (darkest pixel maps here). Default 0.14.
 *   --max-l=<0-1>       Output lightness ceiling (lightest pixel maps here). Default 0.52.
 *
 * Requires jimp (classic 0.x API — Jimp.read/.scan/.writeAsync). Not a
 * project dependency (this is a one-off art tool, not runtime code) —
 * install it ad hoc: npm install jimp@0.22 in a scratch directory and run
 * this script with NODE_PATH pointed at its node_modules, or npm install it
 * locally in scripts/ if this becomes a recurring need.
 */

'use strict';
const fs = require('fs');
const path = require('path');
const Jimp = require('jimp');

function parseArgs(argv) {
    const args = { src: null, dest: null, hue: 228, sat: 0.60, minL: 0.14, maxL: 0.52 };
    for (const raw of argv) {
        if (raw.startsWith('--hue=')) args.hue = parseFloat(raw.slice(6));
        else if (raw.startsWith('--sat=')) args.sat = parseFloat(raw.slice(6));
        else if (raw.startsWith('--min-l=')) args.minL = parseFloat(raw.slice(8));
        else if (raw.startsWith('--max-l=')) args.maxL = parseFloat(raw.slice(8));
        else if (raw.startsWith('--')) throw new Error(`Unknown option: ${raw}`);
        else if (!args.src) args.src = raw;
        else if (!args.dest) args.dest = raw;
        else throw new Error(`Unexpected extra argument: ${raw}`);
    }
    if (!args.src || !args.dest) {
        throw new Error('Usage: node scripts/recolor-sprite.js <src.png> <dest.png> [--hue=228] [--sat=0.6] [--min-l=0.14] [--max-l=0.52]');
    }
    return args;
}

// Some exported PNGs have trailing bytes after the IEND chunk that most
// viewers ignore but pngjs's strict sync parser (which Jimp 0.x uses)
// rejects ("unrecognised content at end of stream"). Truncate right after
// IEND's 4-byte CRC before handing the buffer to Jimp.
function sanitizePng(filePath) {
    const buf = fs.readFileSync(filePath);
    const idx = buf.indexOf(Buffer.from('IEND'));
    if (idx === -1) return buf;
    return buf.slice(0, idx + 4 /* "IEND" */ + 4 /* CRC */);
}

function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h, s;
    const l = (max + min) / 2;
    if (max === min) { h = 0; s = 0; }
    else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            default: h = (r - g) / d + 4;
        }
        h /= 6;
    }
    return [h, s, l];
}

function hue2rgb(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
}

function hslToRgb(h, s, l) {
    if (s === 0) {
        const v = Math.round(l * 255);
        return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [
        Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
        Math.round(hue2rgb(p, q, h) * 255),
        Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
    ];
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const img = await Jimp.read(sanitizePng(path.resolve(args.src)));

    // Pass 1: this image's own min/max lightness among visible pixels, so
    // pass 2's remap uses the sprite's real range rather than an assumed one.
    let minL = 1, maxL = 0;
    img.scan(0, 0, img.bitmap.width, img.bitmap.height, function (x, y, idx) {
        if (this.bitmap.data[idx + 3] === 0) return; // fully transparent
        const [, , l] = rgbToHsl(this.bitmap.data[idx], this.bitmap.data[idx + 1], this.bitmap.data[idx + 2]);
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
    });
    const range = Math.max(maxL - minL, 0.0001);

    // Pass 2: recolor.
    img.scan(0, 0, img.bitmap.width, img.bitmap.height, function (x, y, idx) {
        if (this.bitmap.data[idx + 3] === 0) return;
        const [, , l] = rgbToHsl(this.bitmap.data[idx], this.bitmap.data[idx + 1], this.bitmap.data[idx + 2]);
        const norm = (l - minL) / range;
        const newL = args.minL + norm * (args.maxL - args.minL);
        const [nr, ng, nb] = hslToRgb(args.hue / 360, args.sat, newL);
        this.bitmap.data[idx] = nr;
        this.bitmap.data[idx + 1] = ng;
        this.bitmap.data[idx + 2] = nb;
    });

    await img.writeAsync(path.resolve(args.dest));
    console.log(`Wrote ${args.dest}`);
}

main().catch(err => { console.error(err.message || err); process.exitCode = 1; });

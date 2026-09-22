#!/usr/bin/env node
/**
 * Google Sheet -> duck catalog importer (plan item #19).
 *
 * Duck RNG has no build step and the duck catalog is duplicated by hand in
 * two places: `allDucks` in duck_game_enhanced.html (gameplay + display) and
 * `DUCK_RARITIES` in server/config/ducks.js (leaderboard scoring). This
 * script is the single point that regenerates BOTH from one CSV export of a
 * Google Sheet, so they can't drift out of sync the way a manual edit can.
 *
 * USAGE
 *   node scripts/import-ducks.js <path-to-csv> [options]
 *
 * OPTIONS
 *   --dry-run             Validate and show the diff, write nothing.
 *   --force               Proceed even if ducks would be removed from the
 *                          catalog entirely (see "Renames vs. removals" below).
 *   --renames=Old:New,Old2:New2
 *                          Declare that "Old" was renamed to "New" (etc.), so
 *                          it's reported as a rename instead of a removal+add.
 *
 * CSV FORMAT
 *   Header row required. Columns (case-insensitive, any order):
 *     name         required  - must be unique, must match a saved duck's
 *                              typeName if you're renaming (see below)
 *     rarity       required  - must be one of the rarities already defined
 *                              in RARITY_WEIGHTS (duck_game_enhanced.html)
 *     egg          required  - must match an existing egg's `name` in the
 *                              `eggs` array (this script does not create new
 *                              eggs — add those by hand first, they need a
 *                              color the sheet doesn't carry)
 *     description  optional  - flavor text; blank is fine
 *     emoji        optional  - defaults to the duck emoji if blank
 *     imageUrl     optional  - defaults to '' (plain emoji/color rendering)
 *
 *   A ready-to-fill template matching the current catalog is written next to
 *   this script: scripts/ducks-template.csv
 *
 * RENAMES VS. REMOVALS (why this script can block you)
 *   Player saves reference ducks by name (`userDucks[].typeName`,
 *   `selectedTeam[]`). If a duck's name simply disappears from the CSV, any
 *   player who owns it keeps a save that points at a name the game no longer
 *   recognizes — that duck silently becomes unrenderable/worth 0 points.
 *   So: any duck present in the CURRENT catalog but missing from the new CSV
 *   is treated as a dangerous removal and BLOCKS the import (no files are
 *   written) unless you either
 *     (a) pass --renames=OldName:NewName to declare it was renamed (the
 *         script then reports it as a rename, not a removal — but note this
 *         script only touches the two catalog files; it does NOT touch
 *         player data in production Postgres, so a rename still needs a
 *         manual follow-up migration there, e.g. an UPDATE against the
 *         game_data table's JSON columns, or an alias table per the plan's
 *         suggested approach), or
 *     (b) pass --force to proceed anyway, accepting that owners of the
 *         removed duck(s) will have an orphaned entry.
 */

'use strict';
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(REPO_ROOT, 'duck_game_enhanced.html');
const SERVER_DUCKS_PATH = path.join(REPO_ROOT, 'server', 'config', 'ducks.js');

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const args = { csvPath: null, dryRun: false, force: false, renames: new Map() };
    for (const raw of argv) {
        if (raw === '--dry-run') args.dryRun = true;
        else if (raw === '--force') args.force = true;
        else if (raw.startsWith('--renames=')) {
            const pairs = raw.slice('--renames='.length).split(',').map(s => s.trim()).filter(Boolean);
            for (const pair of pairs) {
                const idx = pair.indexOf(':');
                if (idx === -1) {
                    throw new Error(`Bad --renames entry "${pair}" — expected Old:New`);
                }
                args.renames.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
            }
        } else if (raw.startsWith('--')) {
            throw new Error(`Unknown option: ${raw}`);
        } else if (!args.csvPath) {
            args.csvPath = raw;
        } else {
            throw new Error(`Unexpected extra argument: ${raw}`);
        }
    }
    if (!args.csvPath) {
        throw new Error('Usage: node scripts/import-ducks.js <path-to-csv> [--dry-run] [--force] [--renames=Old:New,...]');
    }
    return args;
}

// ---------------------------------------------------------------------------
// Minimal RFC-4180-ish CSV parser (handles quoted fields, embedded commas,
// embedded newlines, and "" as an escaped quote — enough for a Sheets export,
// without pulling in a dependency for a single-purpose script).
// ---------------------------------------------------------------------------

function parseCsv(text) {
    // Normalize line endings but keep them inside quoted fields intact by
    // parsing character-by-character rather than splitting on newlines first.
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let i = 0;
    const len = text.length;

    function endField() {
        row.push(field);
        field = '';
    }
    function endRow() {
        endField();
        rows.push(row);
        row = [];
    }

    while (i < len) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
                inQuotes = false; i++; continue;
            }
            field += c; i++; continue;
        }
        if (c === '"') { inQuotes = true; i++; continue; }
        if (c === ',') { endField(); i++; continue; }
        if (c === '\r') { i++; continue; } // swallow, \n (or EOF) ends the row
        if (c === '\n') { endRow(); i++; continue; }
        field += c; i++;
    }
    // Final field/row if the file doesn't end with a newline.
    if (field.length > 0 || row.length > 0) endRow();

    // Drop fully blank trailing rows (common with a trailing newline).
    return rows.filter(r => !(r.length === 1 && r[0] === ''));
}

// Canonical field -> accepted header spellings (a raw Sheets export commonly
// uses "Duck Name" instead of "name", etc.). All matching is case-insensitive
// against the trimmed cell.
const HEADER_ALIASES = {
    name: ['name', 'duck name', 'duck', 'type name', 'type'],
    rarity: ['rarity', 'tier'],
    egg: ['egg', 'egg name', 'egg type'],
    description: ['description', 'desc', 'flavor', 'flavor text', 'flavour', 'flavour text'],
    emoji: ['emoji', 'icon'],
    imageurl: ['imageurl', 'image url', 'image', 'sprite', 'sprite url'],
};
const REQUIRED_FIELDS = ['name', 'rarity', 'egg'];

function findHeaderRow(rows) {
    // A real export often has a title row ("Ducks") and/or a blank row above
    // the actual header — skip down to the first row that contains a cell
    // matching one of the "name" aliases; that's the header.
    const nameAliases = HEADER_ALIASES.name;
    for (let i = 0; i < rows.length; i++) {
        const normalized = rows[i].map(c => c.trim().toLowerCase());
        if (normalized.some(c => nameAliases.includes(c))) {
            return i;
        }
    }
    return -1;
}

function rowsToRecords(rows) {
    if (rows.length === 0) throw new Error('CSV is empty.');

    const headerRowIdx = findHeaderRow(rows);
    if (headerRowIdx === -1) {
        throw new Error(
            `Could not find a header row (looked for a column named one of: ${HEADER_ALIASES.name.join(', ')}). ` +
            `Checked ${rows.length} row(s).`
        );
    }
    const rawHeader = rows[headerRowIdx].map(h => h.trim().toLowerCase());

    // Map each column index to its canonical field name, if it matches an
    // accepted alias for one.
    const fieldByColIndex = new Map();
    for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
        const idx = rawHeader.findIndex(h => aliases.includes(h));
        if (idx !== -1) fieldByColIndex.set(idx, canonical);
    }

    const foundFields = new Set(fieldByColIndex.values());
    const missing = REQUIRED_FIELDS.filter(f => !foundFields.has(f));
    if (missing.length) {
        throw new Error(
            `CSV is missing required column(s): ${missing.join(', ')}. ` +
            `Found header columns: ${rows[headerRowIdx].map(h => h.trim()).join(', ')}`
        );
    }

    return rows.slice(headerRowIdx + 1)
        .filter(r => r.some(cell => cell.trim() !== '')) // skip blank rows
        .map((r, idx) => {
            const rec = {};
            fieldByColIndex.forEach((field, colIdx) => { rec[field] = (r[colIdx] || '').trim(); });
            rec.__line = headerRowIdx + idx + 2; // +1 for header row itself, +1 for 1-indexing
            return rec;
        });
}

// ---------------------------------------------------------------------------
// Extract current catalog data out of the two source files by evaluating the
// exact array/object literal each defines — avoids hand-rolling a JS parser,
// and guarantees we're diffing against what the game actually uses today.
// ---------------------------------------------------------------------------

function extractLiteral(source, startMarker, label) {
    const start = source.indexOf(startMarker);
    if (start === -1) throw new Error(`Could not find "${startMarker}" — has the file structure changed?`);
    const openBracket = startMarker.trim().endsWith('[') ? '[' : '{';
    const closeBracket = openBracket === '[' ? ']' : '}';
    // Find the matching close by bracket-depth counting from the opening
    // bracket itself (robust to nested braces/brackets in duck objects).
    const openIdx = source.indexOf(openBracket, start);
    let depth = 0;
    let end = -1;
    for (let i = openIdx; i < source.length; i++) {
        const c = source[i];
        if (c === openBracket) depth++;
        else if (c === closeBracket) {
            depth--;
            if (depth === 0) { end = i; break; }
        }
    }
    if (end === -1) throw new Error(`Unterminated ${label} literal starting at "${startMarker}"`);
    const literalSource = source.slice(openIdx, end + 1);
    // eslint-disable-next-line no-new-func
    return new Function(`'use strict'; return (${literalSource});`)();
}

function readCurrentCatalog() {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const eggs = extractLiteral(html, 'const eggs = [', 'eggs');
    const allDucks = extractLiteral(html, 'const allDucks = [', 'allDucks');
    const rarityWeights = extractLiteral(html, 'const RARITY_WEIGHTS = {', 'RARITY_WEIGHTS');

    const serverSrc = fs.readFileSync(SERVER_DUCKS_PATH, 'utf8');
    const duckRarities = extractLiteral(serverSrc, 'const DUCK_RARITIES = {', 'DUCK_RARITIES');

    return { html, serverSrc, eggs, allDucks, rarityWeights, duckRarities };
}

// ---------------------------------------------------------------------------
// Build the new duck list from CSV records, validating against the eggs and
// rarities the game already knows about.
// ---------------------------------------------------------------------------

function buildNewDucks(records, validEggNames, validRarities) {
    const errors = [];
    const seenNames = new Map(); // lowercase -> original name, for collision checks
    const ducks = [];

    records.forEach(rec => {
        const name = rec.name;
        const rarity = rec.rarity.toLowerCase();
        const egg = rec.egg;
        const description = rec.description || '';
        const emoji = rec.emoji || '🦆';
        const imageUrl = rec.imageurl || '';

        if (!name) { errors.push(`Line ${rec.__line}: missing name.`); return; }
        if (!rarity) { errors.push(`Line ${rec.__line} ("${name}"): missing rarity.`); return; }
        if (!egg) { errors.push(`Line ${rec.__line} ("${name}"): missing egg.`); return; }
        if (!validRarities.includes(rarity)) {
            errors.push(`Line ${rec.__line} ("${name}"): unknown rarity "${rarity}" — must be one of ${validRarities.join(', ')}.`);
        }
        if (!validEggNames.includes(egg)) {
            errors.push(`Line ${rec.__line} ("${name}"): unknown egg "${egg}" — must be one of ${validEggNames.join(', ')} (this script doesn't create new eggs).`);
        }
        const lower = name.toLowerCase();
        if (seenNames.has(lower)) {
            errors.push(`Line ${rec.__line}: duplicate duck name "${name}" (also on an earlier line${seenNames.get(lower) !== name ? `, as "${seenNames.get(lower)}"` : ''}).`);
        }
        seenNames.set(lower, name);

        ducks.push({ name, rarity, emoji, imageUrl, egg, description });
    });

    if (errors.length) {
        throw new Error(`CSV validation failed:\n  - ${errors.join('\n  - ')}`);
    }
    return ducks;
}

// ---------------------------------------------------------------------------
// Diff current vs. new catalog.
// ---------------------------------------------------------------------------

const FIELDS_TO_COMPARE = ['rarity', 'emoji', 'imageUrl', 'egg', 'description'];

function diffCatalogs(current, next, renames) {
    const currentByName = new Map(current.map(d => [d.name, d]));
    const nextByName = new Map(next.map(d => [d.name, d]));

    const added = [...nextByName.keys()].filter(n => !currentByName.has(n));
    const removedRaw = [...currentByName.keys()].filter(n => !nextByName.has(n));

    const renamed = [];
    const removed = [];
    for (const oldName of removedRaw) {
        const declaredNew = renames.get(oldName);
        if (declaredNew && nextByName.has(declaredNew) && !currentByName.has(declaredNew)) {
            renamed.push({ from: oldName, to: declaredNew });
        } else {
            removed.push(oldName);
        }
    }
    const addedMinusRenameTargets = added.filter(n => !renamed.some(r => r.to === n));

    const changed = [];
    for (const name of currentByName.keys()) {
        if (!nextByName.has(name)) continue;
        const a = currentByName.get(name);
        const b = nextByName.get(name);
        const diffFields = FIELDS_TO_COMPARE.filter(f => (a[f] || '') !== (b[f] || ''));
        if (diffFields.length) {
            changed.push({ name, diffFields, from: a, to: b });
        }
    }

    const unchangedCount = current.length - removed.length - renamed.length - changed.length;

    return { added: addedMinusRenameTargets, removed, renamed, changed, unchangedCount };
}

// ---------------------------------------------------------------------------
// Regenerate source text.
// ---------------------------------------------------------------------------

function duckLiteral(d) {
    // JSON.stringify gives correctly-escaped, valid double-quoted JS string
    // literals for arbitrary text (apostrophes, quotes, unicode) without
    // hand-rolling escaping — safer than matching the single-quote style
    // used elsewhere in the file for hand-written entries. These lines are
    // machine-generated by import-ducks.js, so the style differs slightly
    // from hand-written ones on purpose (see comment inserted above them).
    return `        { name: ${JSON.stringify(d.name)}, rarity: ${JSON.stringify(d.rarity)}, emoji: ${JSON.stringify(d.emoji)}, imageUrl: ${JSON.stringify(d.imageUrl)}, egg: ${JSON.stringify(d.egg)}, description: ${JSON.stringify(d.description)} },`;
}

function regenerateHtml(html, newDucks) {
    const marker = 'const allDucks = [';
    const start = html.indexOf(marker);
    const openIdx = html.indexOf('[', start);
    let depth = 0, end = -1;
    for (let i = openIdx; i < html.length; i++) {
        if (html[i] === '[') depth++;
        else if (html[i] === ']') { depth--; if (depth === 0) { end = i; break; } }
    }
    // Include the trailing ';' after the closing bracket.
    const afterBracket = html.indexOf(';', end) + 1;

    const body = newDucks.map(duckLiteral).join('\n');
    const replacement =
        `const allDucks = [\n` +
        `        // --- Generated by scripts/import-ducks.js — edit the source CSV and\n` +
        `        //     re-run the importer rather than hand-editing this block. ---\n` +
        `${body}\n` +
        `    ]`;

    return html.slice(0, start) + replacement + html.slice(afterBracket - 1);
}

function rarityLiteral(name, rarity) {
    return `    ${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)}: ${JSON.stringify(rarity)},`;
}

function regenerateServerDucks(serverSrc, newDucks) {
    const marker = 'const DUCK_RARITIES = {';
    const start = serverSrc.indexOf(marker);
    const openIdx = serverSrc.indexOf('{', start);
    let depth = 0, end = -1;
    for (let i = openIdx; i < serverSrc.length; i++) {
        if (serverSrc[i] === '{') depth++;
        else if (serverSrc[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const afterBrace = serverSrc.indexOf(';', end) + 1;

    const entries = newDucks.map(d => rarityLiteral(d.name, d.rarity));
    // Drop the trailing comma on the last entry to match the existing style.
    if (entries.length) entries[entries.length - 1] = entries[entries.length - 1].replace(/,$/, '');

    const replacement =
        `const DUCK_RARITIES = {\n` +
        `    // Generated by scripts/import-ducks.js — edit the source CSV and\n` +
        `    // re-run the importer rather than hand-editing this block.\n` +
        `${entries.join('\n')}\n` +
        `}`;

    return serverSrc.slice(0, start) + replacement + serverSrc.slice(afterBrace - 1);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
    const args = parseArgs(process.argv.slice(2));

    const csvText = fs.readFileSync(path.resolve(args.csvPath), 'utf8');
    const records = rowsToRecords(parseCsv(csvText));

    const current = readCurrentCatalog();
    const validEggNames = current.eggs.map(e => e.name);
    const validRarities = Object.keys(current.rarityWeights);

    const newDucks = buildNewDucks(records, validEggNames, validRarities);
    const diff = diffCatalogs(current.allDucks, newDucks, args.renames);

    console.log(`Parsed ${newDucks.length} duck(s) from ${args.csvPath}\n`);
    console.log(`Added:     ${diff.added.length}${diff.added.length ? '  (' + diff.added.join(', ') + ')' : ''}`);
    console.log(`Removed:   ${diff.removed.length}${diff.removed.length ? '  (' + diff.removed.join(', ') + ')' : ''}`);
    console.log(`Renamed:   ${diff.renamed.length}${diff.renamed.length ? '  (' + diff.renamed.map(r => `${r.from} -> ${r.to}`).join(', ') + ')' : ''}`);
    console.log(`Changed:   ${diff.changed.length}${diff.changed.length ? '' : ''}`);
    for (const c of diff.changed) {
        console.log(`  - ${c.name}: ${c.diffFields.join(', ')}`);
    }
    console.log(`Unchanged: ${diff.unchangedCount}\n`);

    if (diff.renamed.length) {
        console.log('NOTE: renames are reflected in the catalog files only. Player saves in');
        console.log('production Postgres reference ducks by name (game_data.user_ducks[].typeName');
        console.log('and .selected_team[]) and still point at the OLD name — this script has no');
        console.log('DB access. Follow up with a migration (an UPDATE against those JSON columns,');
        console.log('or an alias table) before/alongside deploying a rename, or owners of the old');
        console.log('name will see a duck the game no longer recognizes.\n');
    }

    if (diff.removed.length && !args.force) {
        console.error(`BLOCKED: ${diff.removed.length} duck(s) present in the current catalog are missing`);
        console.error(`from this CSV and no --renames entry explains them: ${diff.removed.join(', ')}`);
        console.error('Any player who owns one of these keeps a save referencing a name the game');
        console.error('no longer recognizes (unrenderable, worth 0 leaderboard points).');
        console.error('');
        console.error('Fix by either:');
        console.error('  - adding the duck(s) back to the CSV, or');
        console.error('  - passing --renames=OldName:NewName if this was actually a rename, or');
        console.error('  - passing --force to proceed anyway and accept the orphaned saves.');
        process.exitCode = 1;
        return;
    }

    if (args.dryRun) {
        console.log('(--dry-run: no files written)');
        return;
    }

    const newHtml = regenerateHtml(current.html, newDucks);
    const newServerSrc = regenerateServerDucks(current.serverSrc, newDucks);

    fs.writeFileSync(HTML_PATH, newHtml, 'utf8');
    fs.writeFileSync(SERVER_DUCKS_PATH, newServerSrc, 'utf8');

    // Re-read immediately to confirm the write actually landed (this repo
    // lives on OneDrive, which has silently dropped an edit before — see
    // Part 5 of the plan file).
    const verifyHtml = fs.readFileSync(HTML_PATH, 'utf8');
    const verifyServer = fs.readFileSync(SERVER_DUCKS_PATH, 'utf8');
    if (!verifyHtml.includes('Generated by scripts/import-ducks.js')) {
        throw new Error(`Write verification failed: ${HTML_PATH} does not contain the expected generated block after writing.`);
    }
    if (!verifyServer.includes('Generated by scripts/import-ducks.js')) {
        throw new Error(`Write verification failed: ${SERVER_DUCKS_PATH} does not contain the expected generated block after writing.`);
    }

    console.log(`Wrote ${path.relative(REPO_ROOT, HTML_PATH)} and ${path.relative(REPO_ROOT, SERVER_DUCKS_PATH)} (verified on disk).`);
    console.log('\nNext steps:');
    console.log('  1. node --check the server file: node --check server/config/ducks.js');
    console.log('  2. Syntax-check the HTML\'s inline script (see the plan\'s PowerShell snippet).');
    console.log('  3. This changed game logic (the duck catalog) — run the backend test suite: cd server && npm test');
    console.log('  4. Review the diff (git diff) before committing.');
}

try {
    main();
} catch (err) {
    console.error(err.message || err);
    process.exitCode = 1;
}

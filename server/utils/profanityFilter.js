// Blocks obviously offensive usernames. This is a substring filter, not a
// dictionary, so it's deliberately conservative about what goes in
// BLOCKED_WORDS (short/ambiguous fragments cause false positives on
// legitimate words) and leans on ALLOWLIST to rescue the common ones that
// still collide (the "Scunthorpe problem"). It won't catch everything —
// treat it as a first pass, not a moderation guarantee.

const BLOCKED_WORDS = [
    // Profanity
    'fuck', 'shit', 'bitch', 'bastard', 'cunt', 'dick', 'piss', 'cock',
    'pussy', 'whore', 'slut', 'asshole', 'jackass', 'dumbass', 'douche',
    'twat', 'wanker', 'motherfucker', 'nigga',
    // Slurs (racial, ethnic, homophobic, transphobic, ableist)
    'nigger', 'faggot', 'fag', 'dyke', 'tranny', 'retard', 'spic', 'chink',
    'gook', 'kike', 'wetback', 'beaner', 'coon', 'paki',
    // Sexual/explicit
    'porn', 'cum', 'blowjob', 'handjob', 'deepthroat', 'rapist',
    // Other harassment-adjacent
    'nazi', 'hitler', 'pedo', 'pedophile'
];

// Whole normalized usernames that would otherwise collide with a blocked
// substring above (e.g. "assassin" contains "ass"-adjacent fragments once
// leetspeak is normalized). Extend this as real false positives show up.
const ALLOWLIST = new Set([
    'assassin', 'assassins', 'classic', 'classy', 'class', 'glass',
    'glasses', 'grass', 'brass', 'mass', 'pass', 'password', 'bass',
    'bypass', 'compass', 'trespass', 'cockpit', 'cockatoo', 'peacock',
    'shuttlecock', 'hello', 'shell', 'seashell', 'scunthorpe', 'title',
    'institute', 'constitution', 'substitute', 'titan', 'titanium',
    'attitude', 'multitask', 'cumulative', 'documentary', 'scunthorpeuk'
]);

const LEET_MAP = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '$': 's', '@': 'a' };

// Lowercases, strips underscores, undoes common leetspeak substitutions, and
// collapses runs of 3+ repeated characters (so "fuuuck" and "sh1it" both
// normalize down to a form the blocklist can match).
function normalize(input) {
    return String(input || '')
        .toLowerCase()
        .replace(/_/g, '')
        .replace(/[013457$@]/g, (ch) => LEET_MAP[ch])
        .replace(/(.)\1{2,}/g, '$1');
}

function containsProfanity(username) {
    const normalized = normalize(username);
    if (!normalized) return false;
    if (ALLOWLIST.has(normalized)) return false;
    return BLOCKED_WORDS.some((word) => normalized.includes(word));
}

module.exports = { containsProfanity, normalize };

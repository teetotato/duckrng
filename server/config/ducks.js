// Server-side copy of the duck catalog's scoring data, used to compute a
// player's leaderboard points from their saved team.
// duck_game_enhanced.html is where ducks are actually defined (allDucks and
// RARITY_POINTS) — keep this in sync manually when a duck is added, renamed or
// re-rarified; there's no shared module between the frontend and backend. A
// saved duck this file doesn't know about is simply worth 0 points.
const RARITY_POINTS = {
    common: 10,
    rare: 30,
    epic: 100,
    legendary: 300,
    mythical: 1000
};

const DUCK_RARITIES = {
    Ruby: 'common',
    Scarlet: 'rare',
    Cardinal: 'rare',
    Aquamarine: 'rare',
    Azure: 'rare',
    Cerulean: 'epic',
    Sunny: 'common',
    Golden: 'legendary',
    Lemon: 'rare',
    Forest: 'rare',
    Emerald: 'rare',
    Mint: 'epic'
};

// A player's leaderboard score is the points of the ducks on their saved
// team. userDucks is the saved collection ([{ typeName, count, egg, obtained }])
// and selectedTeam is a list of duck names. Each duck type counts once even if
// it's listed twice or owned many times, and a team member only counts if the
// player actually owns that duck — so a hand-edited save can't claim ducks
// it doesn't have.
function calculateTeamPoints(userDucks, selectedTeam) {
    const owned = new Set(
        (Array.isArray(userDucks) ? userDucks : [])
            .map(duck => duck && duck.typeName)
            .filter(name => typeof name === 'string')
    );

    let total = 0;
    for (const name of new Set(Array.isArray(selectedTeam) ? selectedTeam : [])) {
        if (owned.has(name)) total += RARITY_POINTS[DUCK_RARITIES[name]] || 0;
    }
    return total;
}

module.exports = { RARITY_POINTS, DUCK_RARITIES, calculateTeamPoints };

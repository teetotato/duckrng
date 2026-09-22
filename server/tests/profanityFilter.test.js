const { containsProfanity } = require('../utils/profanityFilter');

describe('containsProfanity', () => {
    it('allows clean usernames', () => {
        expect(containsProfanity('ducklover')).toBe(false);
        expect(containsProfanity('QuackMaster99')).toBe(false);
    });

    it('blocks a plain profane username', () => {
        expect(containsProfanity('shitduck')).toBe(true);
    });

    it('blocks leetspeak and underscore obfuscation', () => {
        expect(containsProfanity('f_u_c_k')).toBe(true);
        expect(containsProfanity('sh1t')).toBe(true);
        expect(containsProfanity('a55hole')).toBe(true);
    });

    it('blocks stretched-out obfuscation', () => {
        expect(containsProfanity('fuuuuuck')).toBe(true);
    });

    it('is case-insensitive', () => {
        expect(containsProfanity('FuckYou')).toBe(true);
    });

    it('does not flag allowlisted words that collide with a blocked fragment', () => {
        expect(containsProfanity('classic')).toBe(false);
        expect(containsProfanity('assassin')).toBe(false);
        expect(containsProfanity('scunthorpe')).toBe(false);
    });

    it('handles empty/missing input', () => {
        expect(containsProfanity('')).toBe(false);
        expect(containsProfanity(undefined)).toBe(false);
    });
});

import { describe, expect, it } from 'vitest';
import {
	ALL_CATEGORIES,
	isJoker,
	legalCategories,
	pointsFor,
	rawScore,
	totals,
	type ScoreSheet
} from './yahoo';

describe('rawScore', () => {
	it('scores the upper section by face', () => {
		expect(rawScore('ones', [1, 1, 3, 4, 1])).toBe(3);
		expect(rawScore('sixes', [6, 6, 2, 3, 6])).toBe(18);
		expect(rawScore('fours', [1, 2, 3, 5, 6])).toBe(0);
	});

	it('scores of-a-kind as the sum of all dice', () => {
		expect(rawScore('threeKind', [3, 3, 3, 4, 5])).toBe(18);
		expect(rawScore('threeKind', [3, 3, 4, 4, 5])).toBe(0);
		expect(rawScore('fourKind', [2, 2, 2, 2, 6])).toBe(14);
		expect(rawScore('fourKind', [2, 2, 2, 6, 6])).toBe(0);
		// five of a kind satisfies both
		expect(rawScore('threeKind', [4, 4, 4, 4, 4])).toBe(20);
		expect(rawScore('fourKind', [4, 4, 4, 4, 4])).toBe(20);
	});

	it('scores a full house as exactly three + two', () => {
		expect(rawScore('fullHouse', [2, 2, 5, 5, 5])).toBe(25);
		expect(rawScore('fullHouse', [2, 2, 2, 5, 6])).toBe(0);
		expect(rawScore('fullHouse', [3, 3, 3, 3, 3])).toBe(0); // only via Joker
	});

	it('scores straights', () => {
		expect(rawScore('smallStraight', [1, 2, 3, 4, 6])).toBe(30);
		expect(rawScore('smallStraight', [3, 4, 5, 6, 6])).toBe(30);
		expect(rawScore('smallStraight', [1, 2, 3, 5, 6])).toBe(0);
		expect(rawScore('largeStraight', [2, 3, 4, 5, 6])).toBe(40);
		expect(rawScore('largeStraight', [1, 2, 3, 4, 6])).toBe(0);
		expect(rawScore('largeStraight', [1, 2, 3, 4, 5])).toBe(40);
	});

	it('scores yahoo and chance', () => {
		expect(rawScore('yahoo', [5, 5, 5, 5, 5])).toBe(50);
		expect(rawScore('yahoo', [5, 5, 5, 5, 4])).toBe(0);
		expect(rawScore('chance', [1, 2, 3, 4, 6])).toBe(16);
	});
});

describe('Joker rules', () => {
	const yahoo = [4, 4, 4, 4, 4];

	it('is not a joker until the YAHOO box is filled', () => {
		expect(isJoker({}, yahoo)).toBe(false);
		expect(isJoker({ yahoo: 50 }, yahoo)).toBe(true);
		expect(isJoker({ yahoo: 0 }, yahoo)).toBe(true);
		expect(isJoker({ yahoo: 50 }, [4, 4, 4, 4, 3])).toBe(false);
	});

	it('forces the matching upper box when open', () => {
		expect(legalCategories({ yahoo: 50 }, yahoo)).toEqual(['fours']);
	});

	it('falls back to any open lower box, scoring full value', () => {
		const sheet: ScoreSheet = { yahoo: 50, fours: 12, chance: 10 };
		const legal = legalCategories(sheet, yahoo);
		expect(legal).toEqual(['threeKind', 'fourKind', 'fullHouse', 'smallStraight', 'largeStraight']);
		expect(pointsFor('fullHouse', yahoo, sheet)).toBe(25);
		expect(pointsFor('smallStraight', yahoo, sheet)).toBe(30);
		expect(pointsFor('largeStraight', yahoo, sheet)).toBe(40);
		expect(pointsFor('threeKind', yahoo, sheet)).toBe(20);
	});

	it('falls back to any open upper box (scoring what the dice give) when lower is full', () => {
		const sheet: ScoreSheet = {
			yahoo: 50,
			fours: 12,
			threeKind: 0,
			fourKind: 0,
			fullHouse: 0,
			smallStraight: 0,
			largeStraight: 0,
			chance: 0
		};
		expect(legalCategories(sheet, yahoo)).toEqual(['ones', 'twos', 'threes', 'fives', 'sixes']);
		expect(pointsFor('ones', yahoo, sheet)).toBe(0);
	});

	it('leaves everything open for a normal roll', () => {
		const sheet: ScoreSheet = { ones: 3 };
		expect(legalCategories(sheet, [1, 2, 3, 4, 5])).toHaveLength(ALL_CATEGORIES.length - 1);
	});

	it('does not give joker values when the YAHOO box is still open', () => {
		expect(pointsFor('fullHouse', yahoo, {})).toBe(0);
	});
});

describe('totals', () => {
	it('awards the 35 upper bonus at 63 or more', () => {
		const sheet: ScoreSheet = { ones: 3, twos: 6, threes: 9, fours: 12, fives: 15, sixes: 18 };
		const t = totals(sheet, 0);
		expect(t.upper).toBe(63);
		expect(t.upperBonus).toBe(35);
		expect(t.grand).toBe(98);
	});

	it('withholds the bonus at 62', () => {
		const sheet: ScoreSheet = { ones: 2, twos: 6, threes: 9, fours: 12, fives: 15, sixes: 18 };
		expect(totals(sheet, 0).upperBonus).toBe(0);
	});

	it('adds 100 per extra yahoo', () => {
		expect(totals({ yahoo: 50 }, 2).grand).toBe(250);
	});
});

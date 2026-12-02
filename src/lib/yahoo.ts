// Yahoo! — shared (client + server) rules and types for the dice game.
// Standard Yahtzee scoring, including the Joker rules and the 100-point extra-Yahoo bonus.

export const UPPER_CATEGORIES = ['ones', 'twos', 'threes', 'fours', 'fives', 'sixes'] as const;
export const LOWER_CATEGORIES = [
	'threeKind',
	'fourKind',
	'fullHouse',
	'smallStraight',
	'largeStraight',
	'yahoo',
	'chance'
] as const;
export const ALL_CATEGORIES = [...UPPER_CATEGORIES, ...LOWER_CATEGORIES] as const;

export type UpperCategory = (typeof UPPER_CATEGORIES)[number];
export type LowerCategory = (typeof LOWER_CATEGORIES)[number];
export type Category = (typeof ALL_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
	ones: 'Aces',
	twos: 'Twos',
	threes: 'Threes',
	fours: 'Fours',
	fives: 'Fives',
	sixes: 'Sixes',
	threeKind: '3 of a Kind',
	fourKind: '4 of a Kind',
	fullHouse: 'Full House',
	smallStraight: 'Sm. Straight',
	largeStraight: 'Lg. Straight',
	yahoo: 'YAHOO!',
	chance: 'Chance'
};

export const CATEGORY_HINTS: Record<Category, string> = {
	ones: 'Sum of all ones',
	twos: 'Sum of all twos',
	threes: 'Sum of all threes',
	fours: 'Sum of all fours',
	fives: 'Sum of all fives',
	sixes: 'Sum of all sixes',
	threeKind: 'Three of the same — score the total of all dice',
	fourKind: 'Four of the same — score the total of all dice',
	fullHouse: 'Three of one + two of another — 25',
	smallStraight: 'Four in a row — 30',
	largeStraight: 'Five in a row — 40',
	yahoo: 'Five of the same — 50',
	chance: 'Any dice — score the total'
};

export const DICE_COUNT = 5;
export const ROLLS_PER_TURN = 3;
export const UPPER_BONUS_THRESHOLD = 63;
export const UPPER_BONUS = 35;
export const YAHOO_BONUS = 100;
export const TOTAL_ROUNDS = ALL_CATEGORIES.length; // 13

/** A scorecard: a category is "filled" when it has a number (0 counts as filled). */
export type ScoreSheet = Partial<Record<Category, number>>;

export function isUpper(cat: Category): cat is UpperCategory {
	return (UPPER_CATEGORIES as readonly string[]).includes(cat);
}

function counts(dice: number[]): number[] {
	const c = [0, 0, 0, 0, 0, 0, 0];
	for (const d of dice) c[d]++;
	return c;
}

const sum = (dice: number[]) => dice.reduce((a, b) => a + b, 0);

/** Five dice, all the same face (and actually rolled). */
export function isYahoo(dice: number[]): boolean {
	return dice.length === DICE_COUNT && dice[0] >= 1 && dice.every((d) => d === dice[0]);
}

function hasRun(dice: number[], length: number): boolean {
	const c = counts(dice);
	let run = 0;
	for (let face = 1; face <= 6; face++) {
		run = c[face] > 0 ? run + 1 : 0;
		if (run >= length) return true;
	}
	return false;
}

/** Plain score for a category — no Joker handling. */
export function rawScore(cat: Category, dice: number[]): number {
	const c = counts(dice);
	switch (cat) {
		case 'ones':
		case 'twos':
		case 'threes':
		case 'fours':
		case 'fives':
		case 'sixes': {
			const face = UPPER_CATEGORIES.indexOf(cat) + 1;
			return c[face] * face;
		}
		case 'threeKind':
			return c.some((n) => n >= 3) ? sum(dice) : 0;
		case 'fourKind':
			return c.some((n) => n >= 4) ? sum(dice) : 0;
		case 'fullHouse':
			return c.includes(3) && c.includes(2) ? 25 : 0;
		case 'smallStraight':
			return hasRun(dice, 4) ? 30 : 0;
		case 'largeStraight':
			return hasRun(dice, 5) ? 40 : 0;
		case 'yahoo':
			return isYahoo(dice) ? 50 : 0;
		case 'chance':
			return sum(dice);
	}
}

/** Joker rules apply to a Yahoo rolled after the YAHOO! box has already been filled (50 or 0). */
export function isJoker(sheet: ScoreSheet, dice: number[]): boolean {
	return isYahoo(dice) && sheet.yahoo !== undefined;
}

/** Categories the player may score in with these dice (honours the forced-Joker rules). */
export function legalCategories(sheet: ScoreSheet, dice: number[]): Category[] {
	const open = ALL_CATEGORIES.filter((c) => sheet[c] === undefined);
	if (!isJoker(sheet, dice)) return open;
	// 1) the matching upper box, if still open
	const matching = UPPER_CATEGORIES[dice[0] - 1];
	if (open.includes(matching)) return [matching];
	// 2) otherwise any open lower box
	const lowerOpen = open.filter((c) => !isUpper(c));
	if (lowerOpen.length > 0) return lowerOpen;
	// 3) otherwise any open upper box (scores 0)
	return open;
}

/** Points the dice are worth in a category, including the Joker full-value override. */
export function pointsFor(cat: Category, dice: number[], sheet: ScoreSheet): number {
	if (isJoker(sheet, dice)) {
		if (cat === 'fullHouse') return 25;
		if (cat === 'smallStraight') return 30;
		if (cat === 'largeStraight') return 40;
	}
	return rawScore(cat, dice);
}

export interface SheetTotals {
	upper: number;
	upperBonus: number;
	lower: number;
	yahooBonus: number;
	grand: number;
	filled: number;
}

export function totals(sheet: ScoreSheet, yahooBonuses: number): SheetTotals {
	const upper = UPPER_CATEGORIES.reduce((s, c) => s + (sheet[c] ?? 0), 0);
	const upperBonus = upper >= UPPER_BONUS_THRESHOLD ? UPPER_BONUS : 0;
	const lower = LOWER_CATEGORIES.reduce((s, c) => s + (sheet[c] ?? 0), 0);
	const yahooBonus = yahooBonuses * YAHOO_BONUS;
	const filled = ALL_CATEGORIES.filter((c) => sheet[c] !== undefined).length;
	return {
		upper,
		upperBonus,
		lower,
		yahooBonus,
		grand: upper + upperBonus + lower + yahooBonus,
		filled
	};
}

// ── Shared game view types (what the server sends to every client) ────────────

export interface YahooPlayer {
	id: string;
	name: string;
	sheet: ScoreSheet;
	yahooBonuses: number;
	/** Left the game (or was removed by the DM) — skipped in the turn order. */
	left: boolean;
}

export type YahooStatus = 'lobby' | 'playing' | 'game_over' | 'inactive';

export interface YahooGame {
	sessionId: string;
	status: YahooStatus;
	dmRole: 'player' | 'observer';
	players: YahooPlayer[];
	currentPlayerId: string | null;
	round: number;
	/** Current dice; 0 = not rolled yet this turn. */
	dice: number[];
	/** Which dice were kept on the most recent roll. */
	held: boolean[];
	rollsLeft: number;
	winnerIds: string[];
	eventLog: Array<{ type: string; description: string; timestamp: number }>;
}

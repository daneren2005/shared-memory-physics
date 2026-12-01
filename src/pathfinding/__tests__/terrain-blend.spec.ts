import { blendedSpeed, boxCoverage } from '../terrain-blend';

const CELL = 10;

// One row of tiles with these speeds; anything else is plain ground.
function row(...speeds: Array<number>) {
	return (tileX: number, tileY: number) => tileY === 0 ? speeds[tileX] ?? 1 : 1;
}

const firstTwo = (tileX: number) => tileX < 2;

// A box 4 tiles wide and one high, flush with the tile grid, so each column is a quarter of it.
const quarters = (speeds: Array<number>, fullCoverage?: number) => blendedSpeed(20, 5, 20, 5, CELL, row(...speeds), fullCoverage);

describe('blendedSpeed', () => {
	it('is the speed of the one tile a box sits inside', () => {
		expect(blendedSpeed(15, 5, 4, 4, CELL, row(1, 1.5))).toBe(1.5);
	});

	it('only reads the tiles a box overlaps, not the ones it touches', () => {
		const speedAt = vi.fn<(tileX: number, tileY: number) => number>(row(1, 1.5, 1));

		expect(blendedSpeed(15, 5, 5, 5, CELL, speedAt)).toBe(1.5);
		expect(speedAt).toHaveBeenCalledTimes(1);
	});

	it('blends the time cost of each tile by how much of the box covers it', () => {
		expect(quarters([1.5, 1.5, 1, 1])).toBeCloseTo(1 / (0.5 / 1.5 + 0.5));
	});

	it('gives the full speed once 75% of the box is on it', () => {
		expect(quarters([1.5, 1.5, 1.5, 1])).toBe(1.5);
	});

	it('takes the fastest speed whose tiles and faster cover 75%', () => {
		expect(quarters([2, 2, 1.5, 1])).toBe(1.5);
	});

	it('keeps the blend when it beats the speed reached by coverage', () => {
		const fifths = blendedSpeed(25, 5, 25, 5, CELL, row(2, 2, 2, 1.5, 1));

		expect(fifths).toBeCloseTo(1 / (0.6 / 2 + 0.2 / 1.5 + 0.2));
	});

	it('only rounds up, so a box mostly in mud is slowed by the blend', () => {
		expect(quarters([0.5, 0.5, 0.5, 1])).toBeCloseTo(1 / (0.75 / 0.5 + 0.25));
		expect(quarters([1, 1, 1, 0.5])).toBe(1);
	});

	it('takes a different coverage threshold', () => {
		expect(quarters([1.5, 1.5, 1, 1], 0.5)).toBe(1.5);
		expect(quarters([1.5, 1.5, 1.5, 1], 1)).toBeCloseTo(1 / (0.75 / 1.5 + 0.25));
	});

	it('reads the tile under the centre for a box with no size', () => {
		expect(blendedSpeed(15, 5, 0, 0, CELL, row(1, 1.5))).toBe(1.5);
	});

	it('handles a box bigger than its scratch space', () => {
		expect(blendedSpeed(0, 0, 100, 100, CELL, () => 1.5)).toBe(1.5);
	});
});

describe('boxCoverage', () => {
	it('is the share of the box over matching tiles', () => {
		expect(boxCoverage(20, 5, 20, 5, CELL, firstTwo)).toBeCloseTo(0.5);
		expect(boxCoverage(18, 5, 4, 4, CELL, firstTwo)).toBeCloseTo(0.75);
	});

	it('ignores tiles the box only touches', () => {
		expect(boxCoverage(25, 5, 5, 5, CELL, tileX => tileX !== 2)).toBe(0);
	});

	it('is all or nothing for a box with no size', () => {
		expect(boxCoverage(15, 5, 0, 0, CELL, firstTwo)).toBe(1);
		expect(boxCoverage(25, 5, 0, 0, CELL, firstTwo)).toBe(0);
	});
});

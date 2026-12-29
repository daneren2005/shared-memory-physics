import { sweepSpeeds, type SpeedRange } from './line-of-sight';
import type NavGrid from './nav-grid';
import type { Point } from './path-search';
import { blendedSpeed, FULL_SPEED_COVERAGE, type TileSpeed } from './terrain-blend';

// Turns checked ahead of each kept point; bounds smoothing to O(turns x LOOKAHEAD) sweeps on a long staircase.
const LOOKAHEAD = 24;
// The blend changes smoothly, so a few samples per tile time a leg to within a fraction of a percent.
const SAMPLES_PER_TILE = 8;

// Terrain-aware string pulling over a walkable polyline (start first). A corner is only cut when the straight line is
// clear with `clearance` to spare and is no slower to walk than the stretch it replaces, timed at the blendedSpeed of
// the mover's box, so a path that detoured around mud is not pulled back through it.
export function smoothPath(
	grid: NavGrid, points: ReadonlyArray<Point>, halfWidth: number, halfHeight: number, clearance: number, fullSpeedCoverage = FULL_SPEED_COVERAGE,
): Array<Point> {
	const polyline = dropDuplicates(points);
	if(polyline.length <= 2) {
		return polyline;
	}

	const speedAt: TileSpeed = (tileX, tileY) => grid.terrainSpeed(tileX, tileY);
	// `speeds` are the ones a sweep of the leg touched. Over one kind of ground the time is exact without sampling.
	const timeOf = (a: Point, b: Point, speeds: Readonly<SpeedRange> | undefined, budget: number) => speeds && speeds.slowest === speeds.fastest
		? Math.hypot(b.x - a.x, b.y - a.y) / speeds.slowest
		: walkTime(grid, a, b, halfWidth, halfHeight, speedAt, fullSpeedCoverage, budget);
	const travelled = new Float64Array(polyline.length);
	for(let i = 1; i < polyline.length; i++) {
		const a = polyline[i - 1];
		const b = polyline[i];
		travelled[i] = travelled[i - 1] + timeOf(a, b, sweepSpeeds(grid, a.x, a.y, b.x, b.y, halfWidth, halfHeight), Infinity);
	}

	const turns = [0];
	for(let i = 1; i < polyline.length - 1; i++) {
		if(!isCollinear(polyline[i - 1], polyline[i], polyline[i + 1])) {
			turns.push(i);
		}
	}
	turns.push(polyline.length - 1);

	const result = [polyline[0]];
	let from = 0;
	while(from < turns.length - 1) {
		let to = from + 1;
		// Furthest first. Visibility is not monotonic (a shortcut can fail while a longer one succeeds), so a failure says
		// nothing about the rest of the window.
		const last = Math.min(turns.length - 1, from + LOOKAHEAD);
		for(let candidate = last; candidate >= from + 2; candidate--) {
			const a = polyline[turns[from]];
			const b = polyline[turns[candidate]];
			const speeds = sweepSpeeds(grid, a.x, a.y, b.x, b.y, halfWidth + clearance, halfHeight + clearance);
			if(!speeds) {
				continue;
			}
			// Tolerance for float noise; any real saving or loss is far bigger.
			const budget = travelled[turns[candidate]] - travelled[turns[from]] + 1e-6;
			if(timeOf(a, b, speeds, budget) <= budget) {
				to = candidate;
				break;
			}
		}
		result.push(polyline[turns[to]]);
		from = to;
	}
	return result;
}

// Time to walk a to b at unit base speed, or Infinity once it passes `budget`, which ends a hopeless shortcut early.
function walkTime(
	grid: NavGrid, a: Point, b: Point, halfWidth: number, halfHeight: number, speedAt: TileSpeed, fullSpeedCoverage: number, budget: number,
): number {
	const length = Math.hypot(b.x - a.x, b.y - a.y);
	const samples = Math.max(1, Math.ceil(length / grid.cellSize * SAMPLES_PER_TILE));
	const step = length / samples;
	let time = 0;
	for(let i = 0; i < samples; i++) {
		const t = (i + 0.5) / samples;
		time += step / blendedSpeed(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, halfWidth, halfHeight, grid.cellSize, speedAt, fullSpeedCoverage);
		if(time > budget) {
			return Infinity;
		}
	}
	return time;
}

function isCollinear(a: Point, b: Point, c: Point): boolean {
	return Math.abs((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)) < 1e-9 &&
		(b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) > 0;
}

function dropDuplicates(points: ReadonlyArray<Point>): Array<Point> {
	const result: Array<Point> = [];
	for(const point of points) {
		const last = result[result.length - 1];
		if(!last || last.x !== point.x || last.y !== point.y) {
			result.push(point);
		}
	}
	return result;
}
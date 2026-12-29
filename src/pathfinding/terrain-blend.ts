// Share of a mover's box that must be on tiles at least this fast for it to get that speed outright, so cutting a
// corner of a road (or walking a zigzag one) is not slowed by the verge it brushes.
export const FULL_SPEED_COVERAGE = 0.75;

export type TileSpeed = (tileX: number, tileY: number) => number;
export type TileTest = (tileX: number, tileY: number) => boolean;

let speeds = new Float64Array(16);
let areas = new Float64Array(16);

// Speed of a box of half-size (halfWidth, halfHeight) centred on (x, y): the time cost (1 / speed) of the tiles under
// it weighted by how much of the box each covers, or the fastest speed whose tiles (and faster) cover `fullCoverage`.
export function blendedSpeed(
	x: number, y: number, halfWidth: number, halfHeight: number, cellSize: number, speedAt: TileSpeed, fullCoverage = FULL_SPEED_COVERAGE,
): number {
	if(!(halfWidth > 0) || !(halfHeight > 0)) {
		return speedAt(Math.floor(x / cellSize), Math.floor(y / cellSize));
	}
	const minX = x - halfWidth;
	const maxX = x + halfWidth;
	const minY = y - halfHeight;
	const maxY = y + halfHeight;
	const fromColumn = Math.floor(minX / cellSize);
	const toColumn = Math.ceil(maxX / cellSize) - 1;
	const fromRow = Math.floor(minY / cellSize);
	const toRow = Math.ceil(maxY / cellSize) - 1;
	const needed = (toColumn - fromColumn + 1) * (toRow - fromRow + 1);
	if(needed > speeds.length) {
		speeds = new Float64Array(needed);
		areas = new Float64Array(needed);
	}

	const boxArea = 4 * halfWidth * halfHeight;
	let count = 0;
	let cost = 0;
	let mixed = false;
	for(let row = fromRow; row <= toRow; row++) {
		const height = Math.min(maxY, (row + 1) * cellSize) - Math.max(minY, row * cellSize);
		for(let column = fromColumn; column <= toColumn; column++) {
			const area = height * (Math.min(maxX, (column + 1) * cellSize) - Math.max(minX, column * cellSize)) / boxArea;
			if(area <= 0) {
				continue;
			}
			const speed = speedAt(column, row);
			speeds[count] = speed;
			areas[count] = area;
			mixed ||= speed !== speeds[0];
			count++;
			cost += area / speed;
		}
	}

	if(!mixed && count > 0) {
		return speeds[0];
	}
	let best = 1 / cost;
	for(let i = 0; i < count; i++) {
		const speed = speeds[i];
		if(speed <= best) {
			continue;
		}
		let covered = 0;
		for(let j = 0; j < count; j++) {
			if(speeds[j] >= speed) {
				covered += areas[j];
			}
		}
		// Float noise in the areas must not drop a box sitting exactly on the threshold.
		if(covered >= fullCoverage - 1e-9) {
			best = speed;
		}
	}
	return best;
}

// Share of a box of half-size (halfWidth, halfHeight) centred on (x, y) over tiles passing `covers`, from 0 to 1. A box
// with no size is wholly in the tile under its centre.
export function boxCoverage(x: number, y: number, halfWidth: number, halfHeight: number, cellSize: number, covers: TileTest): number {
	if(!(halfWidth > 0) || !(halfHeight > 0)) {
		return covers(Math.floor(x / cellSize), Math.floor(y / cellSize)) ? 1 : 0;
	}
	const minX = x - halfWidth;
	const maxX = x + halfWidth;
	const minY = y - halfHeight;
	const maxY = y + halfHeight;
	let covered = 0;
	for(let row = Math.floor(minY / cellSize); row <= Math.ceil(maxY / cellSize) - 1; row++) {
		const height = Math.min(maxY, (row + 1) * cellSize) - Math.max(minY, row * cellSize);
		for(let column = Math.floor(minX / cellSize); column <= Math.ceil(maxX / cellSize) - 1; column++) {
			const width = Math.min(maxX, (column + 1) * cellSize) - Math.max(minX, column * cellSize);
			if(width > 0 && height > 0 && covers(column, row)) {
				covered += width * height;
			}
		}
	}
	return covered / (4 * halfWidth * halfHeight);
}

import { expect, test } from 'vitest';
import GridAStar from '../src/pathfinding/grid-a-star';
import NavGrid from '../src/pathfinding/nav-grid';
import type { PathRequest } from '../src/pathfinding/path-search';
import { seededRandom } from '../src/pathfinding/__tests__/grid-fixtures';

const CELL = 32;
const TILES = 256;
const PATHS = 100;

function obstacleGrid(): NavGrid {
	const grid = new NavGrid(TILES, TILES, CELL);
	const random = seededRandom(1);
	for(let i = 0; i < 700; i++) {
		const minX = Math.floor(random() * TILES) * CELL;
		const minY = Math.floor(random() * TILES) * CELL;
		grid.addBlocker({ minX, minY, maxX: minX + (1 + Math.floor(random() * 8)) * CELL, maxY: minY + (1 + Math.floor(random() * 8)) * CELL });
	}
	return grid;
}

// Everyone gets a destination of their own, as in an RTS, so nothing can be shared between searches.
function requests(grid: NavGrid, minTiles: number, maxTiles: number, agentSize: number): Array<PathRequest> {
	const random = seededRandom(2);
	const result: Array<PathRequest> = [];
	while(result.length < PATHS) {
		const startX = random() * TILES * CELL;
		const startY = random() * TILES * CELL;
		const angle = random() * Math.PI * 2;
		const distance = (minTiles + random() * (maxTiles - minTiles)) * CELL;
		const goalX = startX + Math.cos(angle) * distance;
		const goalY = startY + Math.sin(angle) * distance;
		const from = grid.region(grid.tileOf(startX), grid.tileOf(startY));
		if(from && from === grid.region(grid.tileOf(goalX), grid.tileOf(goalY))) {
			result.push({ startX, startY, goalX, goalY, agentWidth: agentSize, agentHeight: agentSize });
		}
	}
	return result;
}

test('paths to separate destinations', async ({ bench }) => {
	const open = obstacleGrid();
	const floored = open.clone();
	for(let i = 0; i < 30; i++) {
		floored.setTerrainSpeed(120 + i % 6, 120 + Math.floor(i / 6), 1.35);
	}
	const search = new GridAStar({ diagonal: true });
	const findAll = (grid: NavGrid, paths: ReadonlyArray<PathRequest>) => () => {
		for(const path of paths) {
			search.findPath(grid, path);
		}
	};
	const short = requests(open, 5, 30, 24);
	const long = requests(open, 80, 200, 24);
	const wide = requests(open, 40, 120, 60);
	const result = await bench.compare(
		bench('100 short paths', findAll(open, short)),
		bench('100 long paths', findAll(open, long)),
		bench('100 long paths, map with a fast floor', findAll(floored, long)),
		bench('100 paths for a 2x2 tile mover', findAll(open, wide)),
	);
	expect(result.get('100 short paths')).toBeDefined();
});

test('a path after a building goes up and comes down', async ({ bench }) => {
	const grid = obstacleGrid();
	const search = new GridAStar({ diagonal: true });
	const [path] = requests(grid, 5, 30, 24);
	const site = { minX: 100 * CELL, minY: 100 * CELL, maxX: 102 * CELL, maxY: 102 * CELL };
	const result = await bench.compare(
		bench('grid unchanged', () => {
			search.findPath(grid, path);
		}),
		bench('blocker added and removed', () => {
			grid.addBlocker(site);
			search.findPath(grid, path);
			grid.removeBlocker(site);
			search.findPath(grid, path);
		}),
	);
	expect(result.get('grid unchanged')).toBeDefined();
});

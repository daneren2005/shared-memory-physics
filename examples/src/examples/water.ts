import type { BaseEntity } from '@daneren2005/shared-memory-ecs';
import type { GameObjects } from 'phaser';
import type { Control } from '../controls';
import type { EntityStyle, Example, ExampleRuntime, ExampleSystemsConfig } from '../example';
import { createWaterGridData, WATER_TOTAL_DRAINED, WATER_TOTAL_POURED } from '../systems/water-grid';
import type { CellRect, WaterGridData } from '../systems/water-grid';
import WaterSystem from '../systems/water-system';
import type { Components, Config } from '../world';

const CELL = 8;
// Terrain is laid, dug and collided with in blocks of several water cells.
const BLOCK_CELLS = 5;
const BLOCK = CELL * BLOCK_CELLS;
const CRATE_SIZE = 32;
const POUR_AMOUNT = 12;

// # ground, S spring, O outlet, C crate.
const LAYOUT = [
	'..............................',
	'...S..........................',
	'..............................',
	'#.............................',
	'#.............................',
	'#......##.....................',
	'#......##.....................',
	'#..C...##.....................',
	'#########.....................',
	'########......................',
	'#######...........#.........OO',
	'######............#....##...##',
	'######............#....##...##',
	'######....####....#....##...##',
	'######....####....#....##...##',
	'######....####....#....##...##',
	'######....####.........##...##',
	'######....####..CC..........##',
	'##############....############',
	'##############################',
];
const BLOCKS_WIDE = LAYOUT[0].length;
const BLOCKS_HIGH = LAYOUT.length;

const WATER_COLOR = 0x0EA5E9;
const SURFACE_COLOR = 0xBAE6FD;
const groundStyle: EntityStyle = { color: 0x57534E, alpha: 1 };
const crateStyle: EntityStyle = { color: 0xD97706, alpha: 1 };

type Entity = BaseEntity<Components, Config>;
type Tool = 'dig' | 'build' | 'pour' | 'drain' | 'crate';
const TOOLS: ReadonlyArray<{ value: Tool, label: string }> = [
	{ value: 'dig', label: 'Dig' },
	{ value: 'build', label: 'Build ground' },
	{ value: 'pour', label: 'Pour water' },
	{ value: 'drain', label: 'Soak up water' },
	{ value: 'crate', label: 'Drop a crate' },
];

const settings = {
	tool: 'dig' as Tool,
	spring: 40,
	floating: { gravity: 900, density: 0.5, drag: 4 },
};

// Rebuilt with every world: `systems` makes it and `create` fills it.
interface Scene {
	grid: WaterGridData
	water: WaterSystem
	sources: Array<CellRect & { rate: number }>
	// Keyed by block index.
	ground: Map<number, Entity>
	crates: Set<Entity>
}
let scene: Scene | undefined;

export const water: Example = {
	id: 'water',
	title: 'Water',
	description: 'A spring trickles into a small basin until it spills over the lip, fills the pit below, and spills '
		+ 'again into a cavern whose chambers only join underground - so the water climbs back up the far shafts to '
		+ 'the same level before running out at the right. The water runs on its own worker as a grid rather than as '
		+ 'bodies, while the ground and crates are ordinary physics entities: the ground is copied into the grid, and '
		+ 'the grid pushes back on the crates with buoyancy, drag and current. Click or drag to dig the ground away, '
		+ 'or pick another tool.',
	backend: 'water',
	// The grid is not interpolated, so it is stepped every frame to look smooth.
	physicsStep: 15,

	systems({ world, forceMainThread, deltaBetweenRuns }: ExampleSystemsConfig) {
		const grid = createWaterGridData(BLOCKS_WIDE * BLOCK_CELLS, BLOCKS_HIGH * BLOCK_CELLS, CELL);
		const sources = findBlocks('S').map(block => ({ ...blockCells(block), rate: settings.spring }));
		const outlets = findBlocks('O').map(blockCells);
		const waterSystem = new WaterSystem(world, { grid, sources, outlets, floating: settings.floating, forceMainThread, deltaBetweenRuns });
		scene = { grid, water: waterSystem, sources, ground: new Map(), crates: new Set() };
		return [waterSystem];
	},

	controls(): Array<Control> {
		return [
			{
				kind: 'select',
				label: 'Click to',
				options: TOOLS,
				value: settings.tool,
				change(value) {
					settings.tool = TOOLS.find(tool => tool.value === value)?.value ?? 'dig';
				},
			},
			{
				kind: 'slider',
				label: 'Spring',
				min: 0,
				max: 300,
				step: 10,
				value: settings.spring,
				format: value => value === 0 ? 'off' : `${value} cells/s`,
				change(value) {
					settings.spring = value;
					for(const source of scene?.sources ?? []) {
						source.rate = value;
					}
				},
			},
			{
				kind: 'slider',
				label: 'Crate density',
				min: 0.1,
				max: 1.5,
				step: 0.05,
				value: settings.floating.density,
				format: value => value > 1 ? `${value.toFixed(2)} (sinks)` : `${value.toFixed(2)} of water`,
				change(value) {
					settings.floating.density = value;
				},
			},
		];
	},

	create(runtime): void {
		for(const block of findBlocks('#')) {
			addGround(runtime, block);
		}
		for(const block of findBlocks('C')) {
			addCrate(runtime, (block % BLOCKS_WIDE + 0.5) * BLOCK, (Math.floor(block / BLOCKS_WIDE) + 0.5) * BLOCK);
		}
	},

	pointerDown(runtime, x, y): void {
		if(settings.tool === 'crate') {
			addCrate(runtime, x, y);
		} else {
			applyTool(runtime, x, y);
		}
	},

	pointerDrag(runtime, x, y): void {
		applyTool(runtime, x, y);
	},

	entityStyle(_runtime, entity): EntityStyle {
		return entity.components.dynamics ? crateStyle : groundStyle;
	},

	drawOver(_runtime, graphics): void {
		if(scene) {
			drawWater(graphics, scene.grid);
		}
	},

	stats(): Record<string, string> {
		if(!scene) {
			return {};
		}
		const { totals } = scene.grid;
		return {
			water: `${Math.round(totals[WATER_TOTAL_POURED] - totals[WATER_TOTAL_DRAINED])} cells`,
			'run off': `${Math.round(totals[WATER_TOTAL_DRAINED])} cells`,
		};
	},
};

function applyTool(runtime: ExampleRuntime, x: number, y: number): void {
	const blockX = Math.floor(x / BLOCK);
	const blockY = Math.floor(y / BLOCK);
	if(!scene || blockX < 0 || blockY < 0 || blockX >= BLOCKS_WIDE || blockY >= BLOCKS_HIGH) {
		return;
	}
	const block = blockY * BLOCKS_WIDE + blockX;

	switch(settings.tool) {
		case 'dig': {
			const ground = scene.ground.get(block);
			if(ground) {
				runtime.world.removeEntity(ground);
				scene.ground.delete(block);
				scene.water.queueEdit({ ...blockCells(block), kind: 'solid', solid: false });
			}
			break;
		}
		case 'build': {
			if(!scene.ground.has(block) && !isCrateInBlock(blockX, blockY)) {
				addGround(runtime, block);
			}
			break;
		}
		case 'pour': {
			scene.water.queueEdit({ ...blockCells(block), kind: 'pour', amount: POUR_AMOUNT });
			break;
		}
		case 'drain': {
			scene.water.queueEdit({ ...blockCells(block), kind: 'drain' });
			break;
		}
	}
}

function addGround(runtime: ExampleRuntime, block: number): void {
	if(!scene) {
		return;
	}
	const x = (block % BLOCKS_WIDE + 0.5) * BLOCK;
	const y = (Math.floor(block / BLOCKS_WIDE) + 0.5) * BLOCK;
	scene.ground.set(block, runtime.world.loadEntity({ x, y, width: BLOCK, height: BLOCK }));
	// Nothing in the library turns a body into grid cells here, so every change has to be made in both places.
	scene.water.queueEdit({ ...blockCells(block), kind: 'solid', solid: true });
}

function addCrate(runtime: ExampleRuntime, x: number, y: number): void {
	const half = CRATE_SIZE / 2;
	const inGround = [[-half, -half], [half, -half], [-half, half], [half, half]].some(([offsetX, offsetY]) =>
		scene?.ground.has(Math.floor((y + offsetY) / BLOCK) * BLOCKS_WIDE + Math.floor((x + offsetX) / BLOCK)));
	if(inGround || x < half || x > runtime.level.width - half) {
		return;
	}
	scene?.crates.add(runtime.world.loadEntity({
		x,
		y,
		width: CRATE_SIZE,
		height: CRATE_SIZE,
		velocityX: 0,
		velocityY: 0,
		accelerationY: settings.floating.gravity,
		interpolate: true,
	}));
}

function isCrateInBlock(blockX: number, blockY: number): boolean {
	const reach = (BLOCK + CRATE_SIZE) / 2;
	return [...scene?.crates ?? []].some(({ components: { transform } }) => transform
		&& Math.abs(transform.x - (blockX + 0.5) * BLOCK) < reach
		&& Math.abs(transform.y - (blockY + 0.5) * BLOCK) < reach);
}

function findBlocks(symbol: string): Array<number> {
	return [...LAYOUT.join('')].flatMap((found, block) => found === symbol ? [block] : []);
}

function blockCells(block: number): CellRect {
	return {
		x: block % BLOCKS_WIDE * BLOCK_CELLS,
		y: Math.floor(block / BLOCKS_WIDE) * BLOCK_CELLS,
		width: BLOCK_CELLS,
		height: BLOCK_CELLS,
	};
}

function drawWater(graphics: GameObjects.Graphics, grid: WaterGridData): void {
	const { cellsWide, cellsHigh, level, falling } = grid;
	graphics.fillStyle(WATER_COLOR, 0.65);
	for(let y = 0; y < cellsHigh; y++) {
		const row = y * cellsWide;
		for(let x = 0; x < cellsWide; x++) {
			// Runs of full cells go down as one rectangle; a full pool is thousands of cells but few runs.
			const start = x;
			while(x < cellsWide && level[row + x] >= 1) {
				x++;
			}
			if(x > start) {
				graphics.fillRect(start * CELL, y * CELL, (x - start) * CELL, CELL);
			}
			if(x === cellsWide) {
				break;
			}

			const depth = level[row + x] * CELL;
			if(depth > 0) {
				graphics.fillRect(x * CELL, (y + 1) * CELL - depth, CELL, depth);
			}
			if(falling[row + x] > 0) {
				const width = Math.min(CELL, Math.max(2, falling[row + x] * CELL));
				graphics.fillRect((x + 0.5) * CELL - width / 2, y * CELL, width, CELL - depth);
			}
		}
	}

	graphics.fillStyle(SURFACE_COLOR, 0.8);
	for(let cell = 0; cell < level.length; cell++) {
		const isSurface = level[cell] > 0.1 && (cell < cellsWide || (level[cell - cellsWide] === 0 && !grid.solid[cell - cellsWide]));
		if(isSurface) {
			graphics.fillRect(cell % cellsWide * CELL, (Math.floor(cell / cellsWide) + 1 - level[cell]) * CELL, CELL, 2);
		}
	}
}

export default water;

import { EntityWorkerSystem } from '@daneren2005/shared-memory-ecs';
import type { BaseWorld, ComponentDefinitionMap } from '@daneren2005/shared-memory-ecs';
import type { Components } from '../world';
import type { CellRect, WaterEdit, WaterGridData } from './water-grid';
import { waterUpdate } from './water-update';
import type { FloatSettings, WaterInitData, WaterUpdateComponents, WaterWorld } from './water-update';

export interface WaterSource extends CellRect {
	// Cells of water per second. Held by reference, so a slider can retune it while it runs.
	rate: number
}

export interface WaterSystemConfig {
	grid: WaterGridData
	sources: ReadonlyArray<WaterSource>
	// Water reaching these leaves the level.
	outlets: ReadonlyArray<CellRect>
	floating: FloatSettings
	forceMainThread: boolean
	deltaBetweenRuns: number
}

// Steps the water grid and floats every entity with dynamics in it. The worker owns the grid; the main thread reads
// `grid` to draw it and changes it only through `queueEdit`.
export default class WaterSystem extends EntityWorkerSystem<Components, WaterUpdateComponents, WaterWorld, WaterInitData> {
	private readonly config: WaterSystemConfig;
	private edits: Array<WaterEdit> = [];

	constructor(world: BaseWorld<ComponentDefinitionMap, Components>, config: WaterSystemConfig) {
		const { grid } = config;
		super(world, {
			name: 'WaterSystem',
			deltaBetweenRuns: config.deltaBetweenRuns,
			required: ['transform', 'velocity', 'dynamics'],
			updateFunction: waterUpdate,
			getInitData: () => ({ grid }),
			forceMainThread: config.forceMainThread,
			getWorker: () => new Worker(new URL('./water.worker.ts', import.meta.url), { type: 'module' }),
		});
		this.config = config;
	}

	// The update's `init` hook only runs on a load, which a world filled with loadEntity and then init()ed never does.
	async init(): Promise<void> {
		await super.init();
		await this.finishLoading();
	}

	queueEdit(edit: WaterEdit): void {
		this.edits.push(edit);
	}

	// Water has to keep flowing with nothing floating in it, where the ECS would skip a system with no entities.
	shouldRun(): boolean {
		return true;
	}

	addDataToWorld(world: WaterWorld): void {
		const seconds = world.elapsedTime / 1000;
		world.edits = [
			...this.edits,
			...this.config.sources.map(({ rate, ...rect }): WaterEdit => ({ ...rect, kind: 'pour', amount: rate * seconds })),
			...this.config.outlets.map((rect): WaterEdit => ({ ...rect, kind: 'drain' })),
		];
		world.floating = this.config.floating;
		this.edits = [];
	}
}

import { EntityWorkerSystem } from '@daneren2005/shared-memory-ecs';
import type { BaseWorld, ComponentDefinitionMap } from '@daneren2005/shared-memory-ecs';
import type { FlowField } from '@daneren2005/shared-memory-physics';
import type { Components } from '../world';
import { flowFollowUpdate } from './flow-follow-update';
import type { FlowFollowComponents, FlowFollowInitData, FlowFollowWorld } from './flow-follow-update';
import type { FollowSettings } from './path-follow-update';
import type { TerrainData } from './terrain';

export interface FlowFollowSystemConfig {
	// Held by reference and sent every run, so the speed slider retunes movers already on their way.
	settings: FollowSettings
	terrain: TerrainData
	opener: FlowField
	walker: FlowField
	forceMainThread: boolean
	deltaBetweenRuns: number
}

// Steers every mover by the flow field for its kind, by writing its velocity and nothing else.
export default class FlowFollowSystem extends EntityWorkerSystem<Components, FlowFollowComponents, FlowFollowWorld, FlowFollowInitData> {
	settings: FollowSettings;

	constructor(world: BaseWorld<ComponentDefinitionMap, Components>, options: FlowFollowSystemConfig) {
		const { terrain, opener, walker } = options;
		super(world, {
			name: 'FlowFollowSystem',
			deltaBetweenRuns: options.deltaBetweenRuns,
			required: ['transform', 'velocity', 'body'],
			updateFunction: flowFollowUpdate,
			getInitData: () => ({ terrain, opener: opener.data, walker: walker.data }),
			forceMainThread: options.forceMainThread,
			getWorker: () => new Worker(new URL('./flow-follow.worker.ts', import.meta.url), { type: 'module' }),
		});
		this.settings = options.settings;
	}

	// The update's `init` hook only runs on a load, which a world filled with loadEntity and then init()ed never does.
	async init(): Promise<void> {
		await super.init();
		await this.finishLoading();
	}

	addDataToWorld(world: FlowFollowWorld): void {
		world.follow = this.settings;
	}
}

import { createFlowFieldUpdate } from '@daneren2005/shared-memory-physics';
import type { FlowFieldInitData, FlowFieldWorld } from '@daneren2005/shared-memory-physics';
import type { Components } from '../world';
import { GATE_CATEGORY } from './pathfinding-update';
import type { TerrainData } from './terrain';
import { syncTerrain, type TerrainSync } from './terrain-sync';

export interface ExampleFlowFieldWorld extends FlowFieldWorld {
	terrain?: TerrainData
	terrainSync?: TerrainSync
}

export interface ExampleFlowFieldInitData extends FlowFieldInitData {
	terrain: TerrainData
}

export const exampleFlowFieldUpdate = createFlowFieldUpdate<Components, ExampleFlowFieldWorld, ExampleFlowFieldInitData>({
	gateCategories: GATE_CATEGORY,
	init: (_navigation, data) => ({ terrain: data?.terrain, terrainSync: { version: -1 } }),
	preRun: world => syncTerrain(world.navigation, world.terrain, world.terrainSync),
});

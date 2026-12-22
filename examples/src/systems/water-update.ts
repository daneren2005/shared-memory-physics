import {
	DYNAMICS_ACCELERATION_X_INDEX,
	DYNAMICS_ACCELERATION_Y_INDEX,
	TRANSFORM_HEIGHT_INDEX,
	TRANSFORM_WIDTH_INDEX,
	TRANSFORM_X_INDEX,
	TRANSFORM_Y_INDEX,
	VELOCITY_DAMPING_INDEX,
} from '@daneren2005/shared-memory-physics';
import type { EntityUpdateComponents, EntityUpdateFunction, EntityWorkerSystemWorld } from '@daneren2005/shared-memory-ecs';
import type { Components } from '../world';
import WaterGrid from './water-grid';
import type { WaterEdit, WaterGridData, WaterSample } from './water-grid';

export interface FloatSettings {
	gravity: number
	// Relative to water: 0.5 floats half out, above 1 sinks.
	density: number
	// Per second, at full submersion. Also how hard a current drags a floater along with it.
	drag: number
}

export type WaterUpdateComponents = {
	transform: Float32Array
	velocity: Float32Array
	dynamics: Float32Array
} & EntityUpdateComponents<Components>;

export interface WaterInitData {
	grid: WaterGridData
}

export interface WaterWorld extends EntityWorkerSystemWorld {
	water?: WaterGrid
	edits?: ReadonlyArray<WaterEdit>
	floating?: FloatSettings
}

// Reused across entities so sampling every step does not allocate.
const sample: WaterSample = { submerged: 0, currentX: 0 };

// Floats one entity: buoyancy and drag go into its dynamics and damping, and physics does the moving.
export const waterUpdate: EntityUpdateFunction<Components, WaterUpdateComponents, WaterWorld, WaterInitData> = (world, _entityId, components) => {
	const { water, floating } = world;
	if(!water || !floating) {
		return;
	}
	const { transform, velocity, dynamics } = components;
	water.sample(
		transform[TRANSFORM_X_INDEX],
		transform[TRANSFORM_Y_INDEX],
		transform[TRANSFORM_WIDTH_INDEX],
		transform[TRANSFORM_HEIGHT_INDEX],
		sample,
	);
	const drag = sample.submerged * floating.drag;
	velocity[VELOCITY_DAMPING_INDEX] = drag;
	// Balances the damping above exactly when the floater is moving with the current.
	dynamics[DYNAMICS_ACCELERATION_X_INDEX] = drag * sample.currentX;
	dynamics[DYNAMICS_ACCELERATION_Y_INDEX] = floating.gravity * (1 - sample.submerged / floating.density);
};

waterUpdate.init = (_world, data) => ({ water: data ? new WaterGrid(data.grid) : undefined });

// The water itself is not an entity, so it is stepped once per run ahead of everything floating in it.
waterUpdate.preRun = world => {
	if(!world.water) {
		return;
	}
	for(const edit of world.edits ?? []) {
		world.water.apply(edit);
	}
	world.water.advance(world.elapsedTime);
};

export default waterUpdate;

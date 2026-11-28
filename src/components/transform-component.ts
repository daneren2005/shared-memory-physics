import {
	TRANSFORM_X_INDEX,
	TRANSFORM_Y_INDEX,
	TRANSFORM_WIDTH_INDEX,
	TRANSFORM_HEIGHT_INDEX,
	TRANSFORM_ANGLE_INDEX,
	TRANSFORM_SIZE,
} from './transform-component-constants';
import { Component } from '@daneren2005/shared-memory-ecs';
import type { ComponentDefinition } from '@daneren2005/shared-memory-ecs';
import type { ComponentLayout } from './component-layout';
import { preparePolygon, type PolygonVertex } from './polygon-component';

// Where an entity is, how big it is, and which way it faces: a position, its box, and the box's rotation.
export interface TransformComponent {
	index: number
	x: number
	y: number
	width: number
	height: number
	angle: number
}

// The defining half of a transform, from the entity template: the size that gives an entity a transform at all
// (a config with no size does not load one). `width`/`height` are the unrotated box and required, since a
// zero-area box never overlaps anything. `angle` is radians counter-clockwise from +x, the game's to set. A
// round entity may give a `radius` instead, loaded as a width and height of its diameter; both at once throws.
export interface TransformConfig {
	width: number
	height: number
	angle?: number
	radius?: number
	// A convex outline; alone its bounds become width/height, alongside them it must fit inside that box.
	vertices?: ReadonlyArray<PolygonVertex>
}
// The live runtime half: the physics system moves the position and can turn the box every run, so both round-trip
// through `save`. Size comes back from the template. `x`/`y` are the centre of the box, not a corner; `angle` is
// radians counter-clockwise from +x.
export interface TransformSerialization {
	x: number
	y: number
	angle?: number
}

class TransformComponentImpl extends Component<Float32Array> implements TransformComponent {
	get x() {
		return this.block[TRANSFORM_X_INDEX];
	}
	set x(value: number) {
		this.block[TRANSFORM_X_INDEX] = value;
	}
	get y() {
		return this.block[TRANSFORM_Y_INDEX];
	}
	set y(value: number) {
		this.block[TRANSFORM_Y_INDEX] = value;
	}
	get width() {
		return this.block[TRANSFORM_WIDTH_INDEX];
	}
	set width(value: number) {
		this.block[TRANSFORM_WIDTH_INDEX] = value;
	}
	get height() {
		return this.block[TRANSFORM_HEIGHT_INDEX];
	}
	set height(value: number) {
		this.block[TRANSFORM_HEIGHT_INDEX] = value;
	}
	get angle() {
		return this.block[TRANSFORM_ANGLE_INDEX];
	}
	set angle(value: number) {
		this.block[TRANSFORM_ANGLE_INDEX] = value;
	}
}

export const transformLayout: ComponentLayout<Float32Array, TransformConfig, TransformSerialization> = {
	type: Float32Array,
	size: TRANSFORM_SIZE,
	// A size marks a config as having a transform. x/y are not listed: they come off a save, not the template.
	loadProperties: ['width', 'height', 'radius', 'vertices'],
	toBlock(config) {
		// A radius is the same size said differently; turn it into width/height so nothing downstream cares. Both
		// at once cannot be honoured, so it throws rather than picking a winner.
		const radius = config.radius;
		const vertices = config.vertices;
		let width = config.width;
		let height = config.height;
		if(vertices !== undefined) {
			if(radius !== undefined) {
				throw new Error('A transform takes polygon vertices or a radius, not both');
			}

			const prepared = preparePolygon(vertices, width, height);
			width = prepared.width;
			height = prepared.height;
		}
		if(radius !== undefined) {
			if(width !== undefined || height !== undefined) {
				throw new Error('A transform takes either a radius or a width and height, not both');
			}

			width = height = radius * 2;
		}

		return [config.x, config.y, width, height, config.angle ?? 0];
	},
};

export const transformDefinition: ComponentDefinition<TransformComponent, Float32Array, TransformConfig, TransformSerialization> = /* @__PURE__ */ (() => ({
	...transformLayout,
	attach(entity, memory, index) {
		return new TransformComponentImpl(memory.getBlock(index), index);
	},
	save(component) {
		const saved: TransformSerialization = {
			x: component.x,
			y: component.y,
		};
		const angle = component.angle;
		if(angle !== 0) {
			saved.angle = angle;
		}

		return saved;
	},
}))();

export default transformDefinition;

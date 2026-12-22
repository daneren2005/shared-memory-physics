import type { Example } from '../example';
import { boids } from './boids';
import { bouncingCircles } from './bouncing-circles';
import { bouncingRectangles } from './bouncing-rectangles';
import { breakout } from './breakout';
import { bulletHell } from './bullet-hell';
import { clickToMove } from './click-to-move';
import { flowFieldStress } from './flow-field-stress';
import { interpolationWalk } from './interpolation-walk';
import { pathfinding } from './pathfinding';
import { pathfindingStress } from './pathfinding-stress';
import { platformer } from './platformer';
import { sensors } from './sensors';
import { water } from './water';

// The order they appear in the nav, and the first one is what a visit with no hash lands on.
export const EXAMPLES: Array<Example> = [
	bouncingCircles,
	bouncingRectangles,
	interpolationWalk,
	clickToMove,
	sensors,
	platformer,
	breakout,
	bulletHell,
	boids,
	pathfinding,
	pathfindingStress,
	flowFieldStress,
	water,
];

export function findExample(id: string): Example | undefined {
	return EXAMPLES.find(example => example.id === id);
}

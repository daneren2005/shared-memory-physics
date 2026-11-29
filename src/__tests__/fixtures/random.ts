import { SharedRandom } from '@daneren2005/shared-memory-ecs';

export function testRandom(): SharedRandom {
	return new SharedRandom(new Uint32Array(4));
}

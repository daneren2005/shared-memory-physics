import type { BaseComponent, ComponentDefinition, ComponentTypedArray } from '@daneren2005/shared-memory-ecs';

// What a worker needs to build a component's block. Kept apart from attach/save so worker bundles drop the classes.
export type ComponentLayout<T extends ComponentTypedArray, Config, Serialization = object> =
	Pick<ComponentDefinition<BaseComponent, T, Config, Serialization>, 'type' | 'size' | 'loadProperties' | 'toBlock'>;
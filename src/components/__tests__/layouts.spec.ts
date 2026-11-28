import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { build } from 'vite';
import type { BaseComponent, ComponentDefinition } from '@daneren2005/shared-memory-ecs';
import { navigationLayouts, navigationRegistry, physicsLayouts, physicsRegistry } from '../registry';

type Layout = Pick<ComponentDefinition<BaseComponent>, 'type' | 'size' | 'loadProperties' | 'toBlock'>;

// Workers write blocks from the layouts that the main thread attaches with the definitions, so they must agree.
it('lays out every component exactly as its definition does', () => {
	const definitions: Record<string, ComponentDefinition<BaseComponent>> = { ...physicsRegistry, ...navigationRegistry };
	const layouts: Record<string, Layout> = { ...physicsLayouts, ...navigationLayouts };
	expect(Object.keys(layouts).sort()).toEqual(Object.keys(definitions).sort());
	for(const [name, definition] of Object.entries(definitions)) {
		const layout = layouts[name];
		expect({ name, type: layout.type, size: layout.size }).toEqual({ name, type: definition.type, size: definition.size });
		expect(layout.loadProperties).toBe(definition.loadProperties);
		expect(layout.toBlock).toBe(definition.toBlock);
	}
});

// Games build each worker as one file from dist/index.js, so this bundles the real library build rather than the
// sources, where the bundler can see purity that the single-file output hides.
it('keeps no component classes or pathfinding code when only the layouts are used', async() => {
	const root = fileURLToPath(new URL('../../..', import.meta.url));
	const [library] = [await build({ root, configFile: root + 'vite.config.ts', logLevel: 'silent', build: { write: false, sourcemap: false } })].flat();
	if(!('output' in library)) {
		throw new Error('Expected a single library build');
	}
	const bundle = await rolldown({
		input: 'entry',
		cwd: root,
		logLevel: 'silent',
		plugins: [{
			name: 'entry',
			resolveId: id => id === 'entry' || id === 'library' ? '\0' + id : null,
			load: id => id === '\0entry' ? 'import { navigationLayouts, physicsLayouts } from "library"; console.log(physicsLayouts, navigationLayouts);' :
				id === '\0library' ? library.output[0].code : null,
		}],
	});
	const { output: [chunk] } = await bundle.generate({ format: 'esm' });
	await bundle.close();
	expect(chunk.code).toContain('toBlock');
	expect(chunk.code).not.toMatch(/\bclass\b/);
	expect(chunk.code).not.toContain('searchIterations');
}, 60_000);
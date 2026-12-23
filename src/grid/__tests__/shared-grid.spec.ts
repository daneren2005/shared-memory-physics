import SharedGrid, { sharedBuffer } from '../shared-grid';

const create = () => SharedGrid.create<Uint8Array>({ width: 4, height: 3, cellSize: 10, type: Uint8Array });

describe('SharedGrid', () => {
	it('reads cells by world position and by cell', () => {
		const grid = create();
		grid.set(2, 1, 7);
		expect(grid.at(29.9, 10)).toBe(7);
		expect(grid.at(30, 10)).toBe(0);
		expect(grid.get(2, 1)).toBe(7);
	});

	it('reads the outside value off every edge and ignores writes there', () => {
		const grid = SharedGrid.create<Float32Array>({ width: 2, height: 2, cellSize: 10, type: Float32Array, outside: -1 });
		expect([grid.at(-0.1, 5), grid.at(5, -0.1), grid.at(20, 5), grid.at(5, 20)]).toEqual([-1, -1, -1, -1]);
		expect(grid.set(2, 0, 5)).toBe(false);
		expect(grid.get(0, 1)).toBe(0);
		expect(grid.version).toBe(0);
	});

	it('only raises the version when a cell really changes', () => {
		const grid = create();
		expect(grid.set(0, 0, 3)).toBe(true);
		expect(grid.set(0, 0, 3)).toBe(false);
		// Stored as 3 in a byte.
		expect(grid.set(0, 0, 259)).toBe(false);
		expect(grid.version).toBe(1);
	});

	it('publishes a whole grid under one version, and nothing when it is the same', () => {
		const grid = create();
		const next = new Uint8Array(12).fill(2);
		expect(grid.publish(next)).toBe(true);
		expect(grid.publish(next)).toBe(false);
		expect(grid.version).toBe(1);
		next[0] = 9;
		expect(grid.get(0, 0)).toBe(2);
	});

	it('does not count an unchanged NaN as a change', () => {
		const grid = SharedGrid.create<Float32Array>({ width: 1, height: 1, cellSize: 1, type: Float32Array });
		expect(grid.publish(new Float32Array([NaN]))).toBe(true);
		expect(grid.publish(new Float32Array([NaN]))).toBe(false);
	});

	it('shares its cells with a grid rebuilt from cloned data, as a worker would', () => {
		const grid = create();
		const other = new SharedGrid(structuredClone(grid.data));
		grid.set(1, 2, 5);
		expect(other.get(1, 2)).toBe(5);
		expect(other.version).toBe(1);
	});

	it('refuses sizes that make no grid and a publish of the wrong size', () => {
		expect(() => SharedGrid.create({ width: 0, height: 3, cellSize: 10, type: Uint8Array })).toThrow('whole number');
		expect(() => SharedGrid.create({ width: 2, height: 3, cellSize: 0, type: Uint8Array })).toThrow('cell size');
		expect(() => create().publish(new Uint8Array(3))).toThrow('12 cells');
	});
});

describe('sharedBuffer', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('is shared where it can be, and a plain buffer where it cannot', () => {
		expect(sharedBuffer(8)).toBeInstanceOf(SharedArrayBuffer);
		vi.stubGlobal('SharedArrayBuffer', undefined);
		const buffer = sharedBuffer(8);
		expect(buffer).toBeInstanceOf(ArrayBuffer);
		expect(buffer.byteLength).toBe(8);
	});
});
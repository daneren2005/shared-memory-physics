export type GridArray = Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array | Float64Array;

export interface GridArrayConstructor<A extends GridArray> {
	new(buffer: ArrayBufferLike): A
	readonly BYTES_PER_ELEMENT: number
}

// Plain so it survives postMessage: send it in a system's init data and rebuild the grid there with `new SharedGrid(data)`.
export interface SharedGridData<A extends GridArray> {
	readonly width: number
	readonly height: number
	readonly cellSize: number
	// What reads off the edge of the grid return.
	readonly outside: number
	readonly values: A
	readonly version: Int32Array
}

export interface SharedGridOptions<A extends GridArray> {
	// In cells.
	width: number
	height: number
	// World units per cell.
	cellSize: number
	type: GridArrayConstructor<A>
	outside?: number
}

// One number per cell, readable from any thread without a message. Meant for a single writer; a reader racing a write
// can see some cells old and some new, but never a half-written cell.
export default class SharedGrid<A extends GridArray> {
	readonly data: SharedGridData<A>;

	constructor(data: SharedGridData<A>) {
		this.data = data;
	}

	static create<A extends GridArray>({ width, height, cellSize, type, outside = 0 }: SharedGridOptions<A>): SharedGrid<A> {
		if(!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
			throw new Error(`SharedGrid needs a positive whole number of cells, got ${width}x${height}`);
		}
		if(!(cellSize > 0)) {
			throw new Error(`SharedGrid needs a positive cell size, got ${cellSize}`);
		}
		return new SharedGrid({
			width,
			height,
			cellSize,
			outside,
			values: new type(sharedBuffer(width * height * type.BYTES_PER_ELEMENT)),
			version: new Int32Array(sharedBuffer(Int32Array.BYTES_PER_ELEMENT)),
		});
	}

	get width(): number {
		return this.data.width;
	}

	get height(): number {
		return this.data.height;
	}

	get cellSize(): number {
		return this.data.cellSize;
	}

	// Goes up after every change, so a reader can redo its work only when there is something new.
	get version(): number {
		return Atomics.load(this.data.version, 0);
	}

	// By world position.
	at(x: number, y: number): number {
		return this.get(Math.floor(x / this.data.cellSize), Math.floor(y / this.data.cellSize));
	}

	// By cell.
	get(cellX: number, cellY: number): number {
		const { width, height, outside, values } = this.data;
		return cellX >= 0 && cellY >= 0 && cellX < width && cellY < height ? values[cellY * width + cellX] : outside;
	}

	// Changes one cell, returning whether it was different. Use `publish` to change many under one version.
	set(cellX: number, cellY: number, value: number): boolean {
		const { width, height, values, version } = this.data;
		if(!(cellX >= 0 && cellY >= 0 && cellX < width && cellY < height)) {
			return false;
		}
		const index = cellY * width + cellX;
		const previous = values[index];
		values[index] = value;
		// Compared after the write, which may have rounded the value to fit the array.
		if(Object.is(values[index], previous)) {
			return false;
		}
		Atomics.add(version, 0, 1);
		return true;
	}

	// Copies in a whole new grid, row by row from the top left, returning whether anything was different. Work the next
	// grid out in an array of your own: building it in `data.values` would show readers the unfinished steps.
	publish(next: A): boolean {
		const { values, version } = this.data;
		if(next.length !== values.length) {
			throw new Error(`SharedGrid holds ${values.length} cells, got ${next.length}`);
		}
		let changed = false;
		for(let i = 0; i < next.length && !changed; i++) {
			changed = !Object.is(next[i], values[i]);
		}
		if(changed) {
			values.set(next);
			Atomics.add(version, 0, 1);
		}
		return changed;
	}
}

// Without SharedArrayBuffer every system runs in-process, where a plain buffer is already shared by reference.
export function sharedBuffer(byteLength: number): ArrayBufferLike {
	return typeof SharedArrayBuffer === 'undefined' ? new ArrayBuffer(byteLength) : new SharedArrayBuffer(byteLength);
}

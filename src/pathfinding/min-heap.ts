// Binary min-heap of integer ids ordered by a primary then secondary key. Keys are captured on push, so an id pushed
// again with a better key simply sits beside its stale entry; the caller skips stale pops.
export default class MinHeap {
	private ids: Int32Array;
	private primary: Float64Array;
	private secondary: Float64Array;
	private count = 0;

	constructor(capacity = 64) {
		this.ids = new Int32Array(capacity);
		this.primary = new Float64Array(capacity);
		this.secondary = new Float64Array(capacity);
	}

	get size(): number {
		return this.count;
	}

	clear(): void {
		this.count = 0;
	}

	push(id: number, primary: number, secondary = 0): void {
		if(this.count === this.ids.length) {
			this.grow();
		}
		// Arrays are held in locals and compared inline: this is the hottest code in a search.
		const { ids, primary: primaries, secondary: secondaries } = this;
		let i = this.count++;
		while(i > 0) {
			const parent = (i - 1) >> 1;
			const parentPrimary = primaries[parent];
			if(primary > parentPrimary || (primary === parentPrimary && secondary >= secondaries[parent])) {
				break;
			}
			ids[i] = ids[parent];
			primaries[i] = parentPrimary;
			secondaries[i] = secondaries[parent];
			i = parent;
		}
		ids[i] = id;
		primaries[i] = primary;
		secondaries[i] = secondary;
	}

	// -1 when empty.
	pop(): number {
		if(this.count === 0) {
			return -1;
		}
		const { ids, primary: primaries, secondary: secondaries } = this;
		const top = ids[0];
		const last = --this.count;
		if(last > 0) {
			const primary = primaries[last];
			const secondary = secondaries[last];
			let i = 0;
			for(let child = 1; child < last; child = i * 2 + 1) {
				let childPrimary = primaries[child];
				const right = child + 1;
				if(right < last) {
					const rightPrimary = primaries[right];
					if(rightPrimary < childPrimary || (rightPrimary === childPrimary && secondaries[right] < secondaries[child])) {
						child = right;
						childPrimary = rightPrimary;
					}
				}
				if(childPrimary > primary || (childPrimary === primary && secondaries[child] >= secondary)) {
					break;
				}
				ids[i] = ids[child];
				primaries[i] = childPrimary;
				secondaries[i] = secondaries[child];
				i = child;
			}
			ids[i] = ids[last];
			primaries[i] = primary;
			secondaries[i] = secondary;
		}
		return top;
	}

	private grow(): void {
		const capacity = this.ids.length * 2;
		const ids = new Int32Array(capacity);
		const primary = new Float64Array(capacity);
		const secondary = new Float64Array(capacity);
		ids.set(this.ids);
		primary.set(this.primary);
		secondary.set(this.secondary);
		this.ids = ids;
		this.primary = primary;
		this.secondary = secondary;
	}
}
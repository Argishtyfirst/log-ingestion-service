const COMPACT_AFTER = 1024;

/** Array.prototype.shift is O(n); this keeps a head index and compacts occasionally. */
export class Fifo<T> {
    private items: Array<T | undefined> = [];
    private head = 0;

    get length(): number {
        return this.items.length - this.head;
    }

    push(item: T): void {
        this.items.push(item);
    }

    shift(): T | undefined {
        if (this.head >= this.items.length) return undefined;
        const item = this.items[this.head];
        // Clear the slot: until the next compaction the array would otherwise keep every dequeued item alive.
        this.items[this.head] = undefined;
        this.head += 1;
        if (this.head >= COMPACT_AFTER && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head);
            this.head = 0;
        }
        return item;
    }

    drain(): T[] {
        const rest = this.items.slice(this.head) as T[];
        this.items = [];
        this.head = 0;
        return rest;
    }
}

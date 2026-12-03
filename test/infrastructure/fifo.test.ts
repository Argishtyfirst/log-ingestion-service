import { describe, expect, it } from 'vitest';
import { Fifo } from '../../src/infrastructure/fifo';

const backingArray = (fifo: Fifo<unknown>) => (fifo as unknown as { items: unknown[] }).items;

describe('Fifo', () => {
    it('returns items in insertion order, and undefined once empty', () => {
        const fifo = new Fifo<number>();
        fifo.push(1);
        fifo.push(2);

        expect([fifo.shift(), fifo.shift(), fifo.shift()]).toEqual([1, 2, undefined]);
        expect(fifo.length).toBe(0);
    });

    it('does not keep dequeued items reachable while the queue stays full', () => {
        const fifo = new Fifo<{ id: number }>();
        for (let i = 0; i < 10_000; i += 1) fifo.push({ id: i });

        for (let i = 0; i < 9_000; i += 1) {
            fifo.shift();
            fifo.push({ id: 10_000 + i });
        }

        expect(fifo.length).toBe(10_000);
        expect(backingArray(fifo).filter((item) => item !== undefined)).toHaveLength(10_000);
    });

    it('drain returns what is left, in order, and empties the queue', () => {
        const fifo = new Fifo<number>();
        for (let i = 0; i < 5; i += 1) fifo.push(i);
        fifo.shift();

        expect(fifo.drain()).toEqual([1, 2, 3, 4]);
        expect(fifo.length).toBe(0);
        expect(fifo.shift()).toBeUndefined();
    });
});

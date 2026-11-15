import { describe, expect, it } from 'vitest';
import { toSeatId } from '../src/domain/identifiers.js';
import { ReplicatedLog } from '../src/sync/replicated-log.js';
import type { LoggedEntry } from '../src/sync/sync-entry.js';

const author = toSeatId('AUTHOR');
const entry = (seq: number): LoggedEntry<string> => ({ id: `id-${seq}`, seq, from: author, value: `value ${seq}` });
const seqs = (log: ReplicatedLog<string>) => log.entries.get().map(({ seq }) => seq);

describe('replicated log', () => {
  it('holds the same entries in the same order, whatever order they arrived in', () => {
    const one = new ReplicatedLog<string>(10);
    const other = new ReplicatedLog<string>(10);
    one.merge([entry(1), entry(2), entry(3)]);
    other.merge([entry(3)]);
    other.merge([entry(1), entry(2)]);
    expect(seqs(other)).toEqual(seqs(one));
  });

  it('keeps only the newest entries, and does not take a dropped one back', () => {
    const log = new ReplicatedLog<string>(2);
    log.merge([entry(1), entry(2), entry(3)]);
    expect(seqs(log)).toEqual([2, 3]);

    expect(log.merge([entry(1)])).toEqual([]);
    expect(seqs(log)).toEqual([2, 3]);
    expect(log.has('id-1')).toBe(false);
  });

  it('gives new entries a place after everything it has seen', () => {
    const log = new ReplicatedLog<string>(10);
    const farAhead = Date.now() + 60_000;
    log.merge([entry(farAhead)]);
    expect(log.nextSeq()).toBeGreaterThan(farAhead);
  });
});

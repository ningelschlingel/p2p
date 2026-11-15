import { describe, expect, it } from 'vitest';
import { isHostAbsent, maySeatBeReleased, type HostAbsenceEvidence } from '../src/domain/liveness.js';
import { DEFAULT_SESSION_CONFIG as config } from '../src/session/session-config.js';

const present: HostAbsenceEvidence = {
  quit: false,
  goneFor: null,
  unreachableFor: null,
  seenByOthers: false,
  hasWitnesses: true,
  signOfLifeAge: 0,
};

describe('seat release', () => {
  it('frees the seat of a player who pressed Leave at once', () => {
    expect(maySeatBeReleased({ ...present, quit: true }, config)).toBe(true);
  });

  it('keeps the seat of a departed player whom someone else still reaches', () => {
    expect(maySeatBeReleased({ ...present, goneFor: config.leftGraceMs, seenByOthers: true }, config)).toBe(false);
  });

  it('frees the seat of a silent player after the full grace', () => {
    expect(maySeatBeReleased({ ...present, unreachableFor: config.seatGraceMs - 1 }, config)).toBe(false);
    expect(maySeatBeReleased({ ...present, unreachableFor: config.seatGraceMs }, config)).toBe(true);
  });
});

describe('host absence', () => {
  it('does not replace a host who is merely unreachable from here', () => {
    expect(isHostAbsent({ ...present, unreachableFor: config.hostLostMs, seenByOthers: true }, config)).toBe(false);
  });

  it('replaces a host that nobody reaches, if someone can confirm it', () => {
    expect(isHostAbsent({ ...present, unreachableFor: config.hostLostMs }, config)).toBe(true);
    expect(isHostAbsent({ ...present, unreachableFor: config.hostLostMs, hasWitnesses: false }, config)).toBe(false);
  });

  it('replaces a host whose sign of life lapsed', () => {
    expect(isHostAbsent({ ...present, signOfLifeAge: config.hostLeaseMs }, config)).toBe(true);
  });
});

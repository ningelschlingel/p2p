import { describe, it } from 'vitest';
import { InMemoryRoomBackend } from '../src/index.js';
import { roomDirectoryContract } from '../src/testing/index.js';

describe('room directory contract: in memory', () => {
  for (const { name, run } of roomDirectoryContract) {
    it(name, () => {
      const backend = new InMemoryRoomBackend();
      return run({ connect: (user) => backend.connect(user) });
    });
  }
});

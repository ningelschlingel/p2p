import { describe, expect, it } from 'vitest';
import { FrameDecoder, FrameEncoder, SLICE_FRAME_TYPE, type Frame } from '../src/mesh/framing.js';

const MAX_FRAME_BYTES = 1_000;

function roundTrip(type: string, payload: unknown): Frame | null {
  const frames = new FrameEncoder(MAX_FRAME_BYTES).encode(type, payload);
  const decoder = new FrameDecoder();
  let whole: Frame | null = null;
  for (const frame of frames) whole = decoder.accept(JSON.parse(JSON.stringify(frame)) as Frame);
  return whole;
}

describe('framing', () => {
  it('sends a small message as one frame', () => {
    const frames = new FrameEncoder(MAX_FRAME_BYTES).encode('greeting', { text: 'hi' });
    expect(frames).toEqual([{ t: 'greeting', p: { text: 'hi' } }]);
  });

  it('slices a big message so that every frame fits, and puts it back together', () => {
    const payload = { text: 'x'.repeat(10_000) };
    const frames = new FrameEncoder(MAX_FRAME_BYTES).encode('big', payload);

    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expect(frame.t).toBe(SLICE_FRAME_TYPE);
      expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThan(MAX_FRAME_BYTES);
    }
    expect(roundTrip('big', payload)).toEqual({ t: 'big', p: payload });
  });

  it('keeps multi-byte characters and quotes intact across slices', () => {
    const payload = { text: '"😀ä"'.repeat(2_000) };
    expect(roundTrip('emoji', payload)).toEqual({ t: 'emoji', p: payload });
  });

  it('drops a message whose slice went missing', () => {
    const frames = new FrameEncoder(MAX_FRAME_BYTES).encode('big', { text: 'y'.repeat(5_000) });
    const decoder = new FrameDecoder();
    const results = frames.filter((_, index) => index !== 1).map((frame) => decoder.accept(frame));
    expect(results.every((result) => result === null)).toBe(true);
  });
});

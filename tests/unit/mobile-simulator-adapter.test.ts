import { describe, expect, it } from 'vitest';
// @ts-expect-error The CLI adapter is plain ESM without type declarations.
import { longPressStatements } from '../../scripts/cli/mobile/simulator-adapter.mjs';

describe('iOS Simulator long press', () => {
  it('holds one point for the requested duration without the unsupported longPressOn property', () => {
    expect(longPressStatements('"50%,40%"', '1500')).toEqual(['- swipe:', '    start: "50%,40%"', '    end: "50%,40%"', '    duration: 1500']);
  });
  it('defaults to 900 ms, rounds to whole milliseconds, and rejects invalid values', () => {
    expect(longPressStatements('"1%,2%"', undefined).at(-1)).toBe('    duration: 900');
    expect(longPressStatements('"1%,2%"', '1200.6').at(-1)).toBe('    duration: 1201');
    expect(() => longPressStatements('"1%,2%"', '-1')).toThrow('--duration-ms');
  });
});

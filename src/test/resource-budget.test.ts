import { describe, expect, it } from 'vitest';
import { KINDLE_LIMITS, ParserBudget, ParserResourceError, rangeFits } from '../core/security/resource-budget';

describe('Binary parser budgets', () => {
  it('charges cumulative output and allocations separately', () => {
    const budget = new ParserBudget('Test document', KINDLE_LIMITS, { output: 6, allocations: 8 });
    budget.charge('output', 3);
    expect(budget.allocate(4)).toHaveLength(4);
    budget.charge('output', 3);
    expect(() => budget.charge('output', 1)).toThrow(ParserResourceError);
    expect(() => budget.allocate(5)).toThrow(/cumulative allocation/);
    expect(budget.allocate(4)).toHaveLength(4);
  });

  it('releases retained bytes without refunding earlier allocations', () => {
    const budget = new ParserBudget('Test document', KINDLE_LIMITS, { allocations: 4, retained: 4, depth: 1 });
    budget.charge('retained', 4);
    budget.allocate(4);
    budget.releaseRetained(4);
    expect(() => budget.charge('retained', 4)).not.toThrow();
    expect(() => budget.allocate(1)).toThrow(ParserResourceError);
    expect(() => budget.checkDepth(2)).toThrow(/recursion depth/);
  });

  it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid arithmetic input %s', (size) => {
    const budget = new ParserBudget('Test document', KINDLE_LIMITS);
    expect(() => budget.allocate(size)).toThrow(/Invalid/);
    expect(rangeFits(size, 1, 10)).toBe(false);
  });
});

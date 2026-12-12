import { describe, it, expect } from 'vitest';
import { useCronValidator, validateCronExpression } from './useCronValidator';

const VALID_PRODUCTION_EXPRESSIONS = [
  '0,30 * * * *', '2,32 * * * *', '4,34 * * * *', '6,36 * * * *',
  '8,38 * * * *', '10,40 * * * *', '12,42 * * * *', '14,44 * * * *',
  '16,46 * * * *', '18,48 * * * *', '20,50 * * * *', '22,52 * * * *',
  '24,54 * * * *', '0 * * * *',
];

describe('useCronValidator', () => {
  it('validates all 14 production cron-job.org expressions', () => {
    for (const expr of VALID_PRODUCTION_EXPRESSIONS) {
      const { isValid, result } = useCronValidator(expr);
      expect(isValid, `"${expr}" should be valid`).toBe(true);
      expect(result.errors).toHaveLength(0);
    }
  });

  it('returns isValid: true and valid fields for a valid expression', () => {
    const { isValid, result } = useCronValidator('0,30 * * * *');
    expect(isValid).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.fields).toHaveLength(5);
    result.fields.forEach(f => { expect(f.valid).toBe(true); expect(f.error).toBeNull(); });
  });

  it('returns isValid: false for an empty expression', () => {
    const { isValid, result } = useCronValidator('');
    expect(isValid).toBe(false);
    expect(result.errors).toContain('Expression is empty');
    result.fields.forEach(f => expect(f.valid).toBe(false));
  });

  it('returns isValid: false for a whitespace-only expression', () => {
    expect(useCronValidator('   ').isValid).toBe(false);
  });

  it('reports missing fields when fewer than 5 are provided', () => {
    const { isValid, result } = useCronValidator('0 30 * *');
    expect(isValid).toBe(false);
    expect(result.errors[0]).toMatch(/Expected 5 fields, got 4/);
    expect(result.fields[4].error).toBe('Missing field');
  });

  it('reports extra fields when more than 5 are provided', () => {
    const { isValid, result } = useCronValidator('0 30 * * * *');
    expect(isValid).toBe(false);
    expect(result.errors[0]).toMatch(/Expected 5 fields, got 6/);
  });
});

describe('useCronValidator — range validation', () => {
  it('detects out-of-range minute values', () => {
    const { isValid, result } = useCronValidator('60 * * * *');
    expect(isValid).toBe(false);
    expect(result.fields[0].error).toMatch(/60 out of range 0–59/);
  });
  it('detects out-of-range hour values', () => {
    expect(useCronValidator('0 24 * * *').isValid).toBe(false);
  });
  it('detects out-of-range day-of-month values', () => {
    expect(useCronValidator('0 0 32 * *').isValid).toBe(false);
  });
  it('detects out-of-range month values', () => {
    expect(useCronValidator('0 0 * 13 *').isValid).toBe(false);
  });
  it('detects out-of-range day-of-week values', () => {
    expect(useCronValidator('0 0 * * 7').isValid).toBe(false);
  });
  it('detects day-of-month value 0 as out of range', () => {
    expect(useCronValidator('0 0 0 * *').isValid).toBe(false);
  });
});

describe('useCronValidator — valid syntax', () => {
  it('accepts wildcard in any field', () => {
    expect(useCronValidator('* * * * *').isValid).toBe(true);
  });
  it('accepts valid ranges', () => {
    expect(useCronValidator('0-30 * 1-15 * *').isValid).toBe(true);
  });
  it('accepts valid steps', () => {
    expect(useCronValidator('*/5 * * * *').isValid).toBe(true);
    expect(useCronValidator('0-10/2 * * * *').isValid).toBe(true);
  });
  it('accepts valid lists', () => {
    expect(useCronValidator('0,15,30,45 * * * *').isValid).toBe(true);
  });
  it('accepts named months and weekdays', () => {
    expect(useCronValidator('0 0 1 JAN *').isValid).toBe(true);
    expect(useCronValidator('0 9 * * MON').isValid).toBe(true);
    expect(useCronValidator('0 9 * * MON-FRI').isValid).toBe(true);
  });
});

describe('useCronValidator — invalid syntax', () => {
  it('detects invalid named values', () => {
    const { result } = useCronValidator('0 0 * * XYZ');
    expect(result.fields[4].error).toMatch(/Unknown value/);
  });
  it('detects non-integer values', () => {
    const { result } = useCronValidator('1.5 * * * *');
    expect(result.fields[0].error).toMatch(/Expected integer/);
  });
  it('detects empty list element', () => {
    const { result } = useCronValidator('0,,30 * * * *');
    expect(result.fields[0].error).toMatch(/Empty list element/);
  });
  it('detects range start exceeding end', () => {
    const { result } = useCronValidator('30-10 * * * *');
    expect(result.fields[0].error).toMatch(/Range start 30 exceeds end 10/);
  });
  it('detects invalid step value (zero)', () => {
    const { result } = useCronValidator('*/0 * * * *');
    expect(result.fields[0].error).toMatch(/Invalid step "0"/);
  });
});

describe('useCronValidator — structured output', () => {
  it('reports all field-level errors with labels', () => {
    const { result } = useCronValidator('99 25 32 13 7');
    expect(result.errors).toHaveLength(5);
    expect(result.errors[0]).toMatch(/^Minute/);
    expect(result.errors[4]).toMatch(/^Day of week/);
  });
  it('returns structured field results with correct metadata', () => {
    const { result } = useCronValidator('0 0 1 JAN *');
    expect(result.fields[0]).toMatchObject({ field: 'minute', min: 0, max: 59, valid: true });
    expect(result.fields[3]).toMatchObject({ field: 'month', min: 1, max: 12, valid: true });
  });
});

describe('validateCronExpression (standalone)', () => {
  it('works without React hook wrapper', () => {
    expect(validateCronExpression('*/10 * * * *').valid).toBe(true);
  });
  it('is deterministic', () => {
    expect(validateCronExpression('0,30 * * * *')).toEqual(validateCronExpression('0,30 * * * *'));
  });
  it('handles leading/trailing whitespace', () => {
    expect(useCronValidator('  0 * * * *  ').isValid).toBe(true);
  });
});
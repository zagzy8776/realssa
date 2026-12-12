/**
 * Cron Expression Validator
 *
 * Validates 5-field cron expressions (minute, hour, day-of-month, month,
 * day-of-week) matching the schedules used by cron-job.org in this project
 * (e.g. `0,30 * * * *`, `2,32 * * * *`, `0 * * * *`).
 *
 * Supports: wildcards, ranges (1-5), steps (star/5, 1-10/2),
 *           lists (1,15,30), named months (JAN-DEC) and days (MON-SUN).
 */

export interface CronFieldResult {
  field: 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek';
  label: string;
  min: number;
  max: number;
  valid: boolean;
  value: string;
  error: string | null;
}

export interface CronValidationResult {
  valid: boolean;
  expression: string;
  errors: string[];
  fields: CronFieldResult[];
}

const FIELD_NAMES = [
  'minute', 'hour', 'dayOfMonth', 'month', 'dayOfWeek',
] as const;

const FIELD_LABELS: Record<string, string> = {
  minute: 'Minute (0–59)',
  hour: 'Hour (0–23)',
  dayOfMonth: 'Day of month (1–31)',
  month: 'Month (1–12)',
  dayOfWeek: 'Day of week (0–6, Sun=0)',
};

const FIELD_RANGES: Record<string, { min: number; max: number }> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dayOfWeek: { min: 0, max: 6 },
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function resolveNamedValue(token: string, field: string): number | null {
  if (field === 'month') return MONTH_NAMES[token.toLowerCase()] ?? null;
  if (field === 'dayOfWeek') return DAY_NAMES[token.toLowerCase()] ?? null;
  return null;
}
function validateAtomValue(
  raw: string, field: string, range: { min: number; max: number },
): { value: number; error: string | null } {
  const num = Number(raw);
  if (Number.isFinite(num)) {
    if (!Number.isInteger(num)) return { value: 0, error: `Expected integer, got "${raw}"` };
    if (num < range.min || num > range.max) return { value: 0, error: `${num} out of range ${range.min}–${range.max}` };
    return { value: num, error: null };
  }
  const named = resolveNamedValue(raw, field);
  if (named !== null) return { value: named, error: null };
  return { value: 0, error: `Unknown value "${raw}"` };
}

function validateAtom(
  atom: string, field: string, range: { min: number; max: number },
): { valid: boolean; error: string | null } {
  // Step: */N, a-b/N, N/N
  const stepMatch = atom.match(/^([^/]+)\/(\d+)$/);
  if (stepMatch) {
    const stepNum = Number(stepMatch[2]);
    if (!Number.isInteger(stepNum) || stepNum <= 0) return { valid: false, error: `Invalid step "${stepMatch[2]}"` };
    return validateAtom(stepMatch[1], field, range);
  }
  // Range: a-b (numeric or named like MON-FRI)
  if (atom.includes('-') && !atom.startsWith('-')) {
    const [start, end] = atom.split('-');
    const sr = validateAtomValue(start, field, range);
    if (sr.error) return { valid: false, error: sr.error };
    const er = validateAtomValue(end, field, range);
    if (er.error) return { valid: false, error: er.error };
    if (sr.value > er.value) return { valid: false, error: `Range start ${start} exceeds end ${end}` };
    return { valid: true, error: null };
  }
  // Single value (including "*")
  if (atom === '*') return { valid: true, error: null };
  const single = validateAtomValue(atom, field, range);
  return { valid: single.error === null, error: single.error };
}
function validateCronField(value: string, field: string): CronFieldResult {
  const range = FIELD_RANGES[field];
  const errors: string[] = [];
  const parts = value.split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) { errors.push('Empty list element'); continue; }
    const result = validateAtom(trimmed, field, range);
    if (result.error) errors.push(result.error);
  }
  return {
    field: field as CronFieldResult['field'],
    label: FIELD_LABELS[field],
    min: range.min,
    max: range.max,
    valid: errors.length === 0,
    value,
    error: errors.length > 0 ? errors.join('; ') : null,
  };
}

/**
 * Validate a 5-field cron expression.
 */
export function validateCronExpression(expression: string): CronValidationResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return {
      valid: false, expression, errors: ['Expression is empty'],
      fields: FIELD_NAMES.map(name => ({
        field: name, label: FIELD_LABELS[name],
        min: FIELD_RANGES[name].min, max: FIELD_RANGES[name].max,
        valid: false, value: '', error: 'Empty expression',
      })),
    };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return {
      valid: false, expression, errors: [`Expected 5 fields, got ${parts.length}`],
      fields: FIELD_NAMES.map((name, i) => ({
        field: name, label: FIELD_LABELS[name],
        min: FIELD_RANGES[name].min, max: FIELD_RANGES[name].max,
        valid: i < parts.length, value: parts[i] ?? '',
        error: i < parts.length ? null : 'Missing field',
      })),
    };
  }
  const fields = parts.map((part, i) => validateCronField(part, FIELD_NAMES[i]));
  const errors = fields.filter(f => !f.valid).map(f => `${f.label}: ${f.error}`);
  return { valid: errors.length === 0, expression, errors, fields };
}

/**
 * React hook for validating cron expressions.
 */
export function useCronValidator(expression: string): {
  result: CronValidationResult;
  isValid: boolean;
} {
  const result = validateCronExpression(expression);
  return { result, isValid: result.valid };
}
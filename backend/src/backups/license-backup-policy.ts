import { BadRequestException } from '@nestjs/common';

const defaults = {
  enabled: true, manual: true, automatic: true, intervalHours: 72,
  quotaBytes: Number.MAX_SAFE_INTEGER, maxArchiveBytes: 536870912, maxCount: 2147483647,
  retentionDays: 0, download: true, restore: true,
};
type Policy = typeof defaults;
const caps: Partial<Policy> = { intervalHours: 168, retentionDays: 3650 };

export function parsePolicy(input: unknown): Partial<Policy> {
  if (input === null) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Invalid policy.');
  for (const [name, value] of Object.entries(input)) {
    const key = name as keyof Policy;
    if (!Object.hasOwn(defaults, key) || typeof value !== typeof defaults[key] ||
        (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 1 || value > Number(caps[key] ?? defaults[key]))))
      throw new BadRequestException('Invalid backup entitlement.');
  }
  return input as Partial<Policy>;
}

export function resolvePolicy(plan: unknown, license: unknown) {
  const base = { ...defaults, ...parsePolicy(plan) };
  const overrides = parsePolicy(license);
  return { base, overrides, effective: { ...base, ...overrides } };
}

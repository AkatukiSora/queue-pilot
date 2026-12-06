import { describe, expect, it } from 'vitest';
import { parseManifestEvent } from '../domain/tenant-manifest.ts';
import { eventRequestSettings } from './event-request-settings.ts';

function manifestEvent(
  slotCount: number,
  id = '30000000-0000-4000-8000-000000000002',
) {
  const days = Math.ceil(slotCount / 50);
  const schedule = Array.from({ length: days }, (_, index) => {
    const date = new Date(Date.UTC(2027, 0, 1 + index))
      .toISOString()
      .slice(0, 10);
    const finalDaySlots = slotCount - (days - 1) * 50;
    return {
      date,
      firstStart: '08:00',
      lastStart: index === days - 1 && finalDaySlots < 50 ? '08:00' : '16:10',
      intervalMinutes: 10,
      experienceMinutes: 8,
      turnoverMinutes: 2,
    };
  });
  const parsed = parseManifestEvent({
    id,
    slug: 'benchmark',
    title: 'Benchmark event',
    timeZone: 'Asia/Tokyo',
    startsAt: '2026-12-31T00:00:00Z',
    endsAt: '2028-01-01T00:00:00Z',
    numberScope: 'event',
    equipment: [{ id: 'device', label: 'Device' }],
    schedule,
    copy: { receiptTitle: 'Ticket', arrivalGuidance: 'Check in' },
    defaultPrinterId: 'printer',
    printers: [{ id: 'printer', label: 'Printer' }],
  });
  if (!parsed.ok) throw new Error('The event fixture is invalid.');
  return parsed.value;
}

describe('eventRequestSettings', () => {
  it('reuses only frozen slots and recomputes request-specific values', () => {
    const event = manifestEvent(50);
    const first = eventRequestSettings(event, 'https://one.example/');
    const second = eventRequestSettings(event, 'https://two.example/');

    expect(second.slotSchedule).toBe(first.slotSchedule);
    expect(second.version2Print.publicBaseURL).toBe('https://two.example/');
    expect(second.eventEndAt).not.toBe(first.eventEndAt);
    expect(Object.isFrozen(first.slotSchedule)).toBe(true);
    expect(Object.isFrozen(first.slotSchedule[0])).toBe(true);
  });

  it('keys expanded slots by event identity and caches exactly 5000 slots', () => {
    const firstEvent = manifestEvent(5000);
    const secondEvent = manifestEvent(
      5000,
      '30000000-0000-4000-8000-000000000003',
    );
    const first = eventRequestSettings(firstEvent, 'https://example.invalid/');
    const sameEvent = eventRequestSettings(
      firstEvent,
      'https://example.invalid/',
    );
    const otherEvent = eventRequestSettings(
      secondEvent,
      'https://example.invalid/',
    );

    expect(first.slotSchedule).toHaveLength(5000);
    expect(sameEvent.slotSchedule).toBe(first.slotSchedule);
    expect(otherEvent.slotSchedule).not.toBe(first.slotSchedule);
  });

  it('does not cache an expansion larger than 5000 slots', () => {
    const event = manifestEvent(5001);
    const first = eventRequestSettings(event, 'https://example.invalid/');
    const second = eventRequestSettings(event, 'https://example.invalid/');

    expect(first.slotSchedule).toHaveLength(5001);
    expect(second.slotSchedule).toHaveLength(5001);
    expect(second.slotSchedule).not.toBe(first.slotSchedule);
  });
});

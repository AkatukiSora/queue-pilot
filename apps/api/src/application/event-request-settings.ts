import {
  expandManifestSchedule,
  type ManifestEvent,
} from '../domain/tenant-manifest.ts';
import type { Slot } from '../domain/ticket.ts';

export type EventRequestSettings = {
  eventEndAt: Date;
  numberScope: ManifestEvent['numberScope'];
  slotSchedule: readonly Readonly<Slot>[];
  timeZone: string;
  version2Print: {
    timeZone: string;
    publicBaseURL: string;
    copy: ManifestEvent['copy'];
  };
};

export type LegacyEventSettings = {
  eventEndAt: Date;
  numberScope: ManifestEvent['numberScope'];
  slotSchedule: readonly Slot[];
};

const slotScheduleCache = new WeakMap<
  ManifestEvent,
  readonly Readonly<Slot>[]
>();

export function eventRequestSettings(
  event: ManifestEvent,
  publicBaseURL: string,
): EventRequestSettings {
  let slotSchedule = slotScheduleCache.get(event);
  if (slotSchedule === undefined) {
    const equipmentLabels = new Map(
      event.equipment.map(({ id, label }) => [id, label]),
    );
    slotSchedule = expandManifestSchedule(event).map((slot) => {
      const equipment = equipmentLabels.get(slot.equipmentId);
      if (equipment === undefined) {
        throw new Error('Event schedule references unknown equipment.');
      }
      return {
        slotStartsAt: slot.startsAt,
        equipment,
        experienceMinutes: slot.experienceMinutes,
        intervalMinutes: slot.intervalMinutes,
      };
    });
    if (slotSchedule.length <= 5000) {
      for (const slot of slotSchedule) Object.freeze(slot);
      Object.freeze(slotSchedule);
      slotScheduleCache.set(event, slotSchedule);
    }
  }
  return {
    eventEndAt: new Date(event.endsAt),
    numberScope: event.numberScope,
    slotSchedule,
    timeZone: event.timeZone,
    version2Print: {
      timeZone: event.timeZone,
      publicBaseURL,
      copy: event.copy,
    },
  };
}

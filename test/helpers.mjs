import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WatershedService } from '../src/service.mjs';
import { OwnershipRegistry } from '../src/domain/ownership.mjs';
import { ObservationBook, IncidentBook } from '../src/domain/incidents.mjs';
import { recheckDeadline, addDays, isPastDeadline } from '../src/domain/dates.mjs';

export const ARCHIVE = new URL('../data/watershed-log.json', import.meta.url);

export const coord = { id: 'coord-1', role: 'coordinator' };
export const coord2 = { id: 'coord-2', role: 'coordinator' };
export const riverA = { id: 'u-a', role: 'unit', unit: 'river-a' };
export const riverB = { id: 'u-b', role: 'unit', unit: 'river-b' };
export const parkF = { id: 'u-f', role: 'unit', unit: 'park-f' };
export const wetlandC = { id: 'u-c', role: 'unit', unit: 'wetland-c' };
export const observer = { id: 'surveyor-21', role: 'observer' };

export async function serviceAt(date = '2026-06-30', options = {}) {
  let now = `${date}T09:00:00.000Z`;
  const svc = await WatershedService.fromArchive(ARCHIVE, {
    clock: () => new Date(now)
  });
  svc.setClock = value => { now = typeof value === 'string' ? value : value.toISOString(); };
  return svc;
}

export function incidentOf(svc, observationIds = ['OB4', 'OB2']) {
  return svc.createIncident(coord, {
    observationIds,
    confirmSameObject: true
  });
}

export function plannedIncident(svc, grids = ['g7', 'g8', 'g9']) {
  const inc = incidentOf(svc);
  svc.decideRecheck(coord, inc.incidentId, { grids });
  return inc.incidentId;
}

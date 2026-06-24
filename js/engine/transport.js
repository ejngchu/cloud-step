/* ============================================================
 *  云途 · 交通方式评估引擎
 * ============================================================ */

import { haversineKm } from '../utils/geo.js';
import { CITY_COORDS, DESTINATION_HUBS, cityNameCN } from '../constants.js';

const DEFAULT_START = 'shanghai';

function resolveStartCity(start) {
  if (!start) return null;
  const key = String(start).toLowerCase().replace(/市|省/g, '').trim();
  if (CITY_COORDS[key]) return { key, ...CITY_COORDS[key] };
  const hitByCn = Object.entries(CITY_COORDS).find(([k, v]) => v.name === start || v.name.indexOf(start) >= 0);
  if (hitByCn) return { key: hitByCn[0], ...hitByCn[1] };
  const hitByPrefix = Object.keys(CITY_COORDS).find(k => k.indexOf(key) === 0);
  if (hitByPrefix) return { key: hitByPrefix, ...CITY_COORDS[hitByPrefix] };
  return null;
}

function calcPlane(distanceKm, people) {
  const basePrice = 1.5 * distanceKm;
  const price = Math.max(300, Math.round(basePrice / 50) * 50);
  const hours = 2 + (distanceKm / 800);
  return {
    mode: 'plane', label: '飞机', icon: '✈️',
    distanceKm: Math.round(distanceKm),
    durationHours: Math.round(hours * 10) / 10,
    pricePerPerson: price, costPerPerson: price,
    totalCost: price * people, isPerVehicle: false,
    pros: ['速度快', '长距离首选'],
    cons: ['需提前到机场', '受天气影响大', '节假日涨价明显'],
    feasible: true
  };
}

function calcTrain(distanceKm, people) {
  const price = Math.round(distanceKm * 0.5 / 10) * 10;
  const hours = 1 + (distanceKm / 280);
  return {
    mode: 'train', label: '高铁', icon: '🚄',
    distanceKm: Math.round(distanceKm),
    durationHours: Math.round(hours * 10) / 10,
    pricePerPerson: price, costPerPerson: price,
    totalCost: price * people, isPerVehicle: false,
    pros: ['准点率高', '市区到市区', '受天气影响小'],
    cons: ['长途不如飞机划算', '节假日票紧张'],
    feasible: true
  };
}

function calcDrive(distanceKm, people) {
  const cost = Math.round(distanceKm * 0.9 / 10) * 10;
  const hours = distanceKm / 80;
  const feasible = distanceKm <= 1000 && hours <= 12;
  return {
    mode: 'drive', label: '自驾', icon: '🚗',
    distanceKm: Math.round(distanceKm),
    durationHours: Math.round(hours * 10) / 10,
    pricePerPerson: cost, costPerPerson: cost,
    totalCost: cost, isPerVehicle: true,
    pros: ['自由度高', '行李方便'],
    cons: ['长途疲劳', '需考虑停车/违章'],
    feasible,
    feasibilityNote: !feasible ? `单程 ${Math.round(distanceKm)} km（约 ${Math.round(hours)} h），自驾过长，建议飞机/高铁` : null
  };
}

function compareModes(startKey, destKey, people) {
  const start = resolveStartCity(startKey) || CITY_COORDS[DEFAULT_START];
  const hubs = DESTINATION_HUBS[destKey] || [destKey];
  const primaryHubKey = hubs[0];
  const dest = CITY_COORDS[primaryHubKey] || resolveStartCity(destKey);
  if (!dest) {
    return { startCity: start, destination: destKey, modes: [], error: `未能定位"${destKey}"` };
  }
  const distanceKm = haversineKm(start, dest);
  people = Number(people) || 2;

  const modes = [calcPlane(distanceKm, people), calcTrain(distanceKm, people), calcDrive(distanceKm, people)];
  const feasibleModes = modes.filter(m => m.feasible);
  const recommended = feasibleModes.length
    ? feasibleModes.slice().sort((a, b) => (a.durationHours * 50 + a.totalCost / people) - (b.durationHours * 50 + b.totalCost / people))[0]
    : modes[0];

  return {
    startCity: { key: start.key || startKey, name: start.name, lat: start.lat, lng: start.lng },
    destination: { key: destKey, name: dest.name, hubKey: primaryHubKey, lat: dest.lat, lng: dest.lng },
    distanceKm: Math.round(distanceKm),
    modes, recommended,
    allFeasible: feasibleModes.length > 0,
    infeasibleModes: modes.filter(m => !m.feasible).map(m => m.label),
    hubs
  };
}

function calcBetweenCities(cityKeyA, cityKeyB, people) {
  const a = CITY_COORDS[cityKeyA];
  const b = CITY_COORDS[cityKeyB];
  if (!a || !b) return null;
  const d = haversineKm(a, b);
  const train = calcTrain(d, people);
  const drive = calcDrive(d, people);
  const preferred = d < 150 ? drive : train;
  return {
    from: { key: cityKeyA, name: a.name, lat: a.lat, lng: a.lng },
    to: { key: cityKeyB, name: b.name, lat: b.lat, lng: b.lng },
    distanceKm: Math.round(d),
    options: [train, drive],
    recommended: preferred
  };
}

function feasibilityAssessment(transportComp, totalDays) {
  if (!transportComp?.recommended) return null;
  const availableHours = totalDays * 10;
  const travelHoursOneWay = transportComp.recommended.durationHours;
  const totalTravel = travelHoursOneWay * 2;
  const ratio = totalTravel / availableHours;

  let assessment, level;
  if (ratio < 0.25) {
    assessment = '交通时间合理'; level = 'good';
  } else if (ratio < 0.4) {
    assessment = '交通略长，建议加 1 天或换更快方式'; level = 'warning';
  } else {
    assessment = `交通占比过高（往返约 ${Math.round(totalTravel)} h，占可用时间约 ${Math.round(ratio * 100)}%），建议至少加 ${Math.ceil((totalTravel - 0.25 * availableHours) / 8)} 天或改飞机`;
    level = 'danger';
  }

  return {
    level, message: assessment,
    ratio: Math.round(ratio * 1000) / 10,
    travelHoursOneWay, travelHoursRoundTrip: Math.round(totalTravel * 10) / 10,
    availableHours
  };
}

export { compareModes, calcBetweenCities, feasibilityAssessment, resolveStartCity, CITY_COORDS, DESTINATION_HUBS };
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Every city and town with 1,000 people or more, from GeoNames (CC BY 4.0, geonames.org),
 * built by scripts/build-places.py into geo/places.tsv.gz. People's places come only from
 * here: chosen from the list, or the nearest one to where their phone is.
 */
export type Place = { id: number; name: string; ascii: string; country: string; region: string; lat: number; lon: number; population: number };

let byCountry: Map<string, Place[]> | null = null;
let all: Place[] = [];

function load() {
  if (byCountry) return byCountry;
  const text = gunzipSync(readFileSync(resolve(process.cwd(), "geo/places.tsv.gz"))).toString("utf8");
  byCountry = new Map();
  all = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [id, name, ascii, country, region, lat, lon, population] = line.split("\t");
    const place: Place = { id: Number(id), name: name!, ascii: ascii || name!, country: country!, region: region ?? "", lat: Number(lat), lon: Number(lon), population: Number(population) || 0 };
    all.push(place);
    const list = byCountry.get(place.country) ?? [];
    list.push(place);
    byCountry.set(place.country, list);
  }
  // Biggest first, so searches and ties favour the place people mean.
  for (const list of byCountry.values()) list.sort((a, b) => b.population - a.population);
  return byCountry;
}

/** Lower case without accents: "São Paulo" → "sao paulo". */
export const plain = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

/** Places in a country whose name starts with (then contains) what was typed, biggest first. */
export function searchPlaces(country: string, query: string, limit = 20) {
  const list = load().get(country.toUpperCase()) ?? [];
  const q = plain(query);
  if (!q) return list.slice(0, limit);
  const starts: Place[] = [];
  const has: Place[] = [];
  for (const p of list) {
    const a = plain(p.ascii);
    const n = plain(p.name);
    if (a.startsWith(q) || n.startsWith(q) || a.includes(` ${q}`)) starts.push(p);
    else if (a.includes(q) || n.includes(q)) has.push(p);
    if (starts.length >= limit) break;
  }
  return [...starts, ...has].slice(0, limit);
}

/** How many places are listed (0 if the list didn't load): shown on /health. */
export function placeCount() {
  try {
    load();
    return all.length;
  } catch {
    return 0;
  }
}

export const placeById = (id: number) => (load(), all.find((p) => p.id === id) ?? null);

/** The listed place with this name in a country (the biggest, if several share it). */
export function findPlace(country: string | null | undefined, name: string) {
  if (!country) return null;
  const q = plain(name);
  return load().get(country.toUpperCase())?.find((p) => plain(p.name) === q || plain(p.ascii) === q) ?? null;
}

const km = (a: { lat: number; lon: number }, lat: number, lon: number) => {
  const x = ((a.lon - lon) * Math.PI) / 180 * Math.cos((((a.lat + lat) / 2) * Math.PI) / 180);
  const y = ((a.lat - lat) * Math.PI) / 180;
  return Math.sqrt(x * x + y * y) * 6371;
};

/**
 * Where a position is, in listed names: the city is the biggest listed place within 30 km (so
 * Lekki is a town in Lagos, Bushwick a part of New York), the town the nearest place when it's a
 * different one within 10 km. Nothing about the position itself is kept.
 */
export function placeNear(lat: number, lon: number) {
  load();
  let nearest: Place | null = null;
  let nearestKm = Infinity;
  let biggest: Place | null = null;
  for (const p of all) {
    if (Math.abs(p.lat - lat) > 1 || Math.abs(p.lon - lon) > 1.5) continue;
    const d = km(p, lat, lon);
    if (d < nearestKm) [nearest, nearestKm] = [p, d];
    if (d <= 30 && (!biggest || p.population > biggest.population)) biggest = p;
  }
  if (!nearest) return null;
  const city = biggest ?? nearest;
  const town = nearest !== city && nearestKm <= 10 ? nearest : null;
  return { city, town };
}

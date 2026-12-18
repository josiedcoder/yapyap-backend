/** What people can say they're into. Same list as the app's (mobile src/data/interests.ts). */
export const interests = [
  "Music", "Comedy", "Dance", "Games", "Food", "Fashion", "Beauty", "Sports", "Fitness", "Travel", "Talk shows", "Podcasts", "Faith",
  "Tech", "Art", "Books", "Movies", "Photography", "Pets", "Cars", "Business", "Education", "Nature", "News", "Dating", "Family",
] as const;

const byLower = new Map(interests.map((i) => [i.toLowerCase(), i as string]));

/** The list's spelling of each, unknown ones dropped, no repeats. */
export const cleanInterests = (list: string[]) => [...new Set(list.map((i) => byLower.get(i.trim().toLowerCase())).filter((i): i is string => !!i))];
